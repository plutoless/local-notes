import {revisionState, conflictView} from './revision-graph.js';
import {safePath} from './core.js';
// Draft-backed creation retains the Workspace, entity and revision needed to retry.
export const storageReceiptTimeout = 15_000;
const indexNeedsRebuild = error => /INDEX_REBUILD_REQUIRED|malformed|not a database|corrupt/i.test(error.message);
// The native index can return the same JSON object with a different key order.
function canonicalRecordJSON(record) {
  return JSON.stringify(record, (_, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
}
class RecordChangedError extends Error {
  constructor() { super('Action changed; reopen it before editing'); }
}
export const ACTION_STATES = ['todo', 'in-progress', 'waiting', 'completed', 'canceled'];
export const newUUID = () => {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64; bytes[8] = (bytes[8] & 63) | 128;
  const hex = [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
export function localDay(date = new Date()) {
  return [String(date.getFullYear()).padStart(4, '0'), String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0')].join('-');
}
function validDay(day) {
  return typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(Date.parse(day)) &&
    new Date(day).toISOString().slice(0, 10) === day;
}
export function canPlan(action) {
  return !action.deleted && !action.syncState && ['todo', 'in-progress'].includes(action.status);
}

// Older clients can drop the date on an ordinary edit, or retain a stale
// date on removal. Derive a view only after validating the revision graph.
// Current files, immutable history and conflict evidence keep their raw bytes.
export function effectivePlan(record, history) {
  if (record.entityType !== 'action') return record;
  if (record.focusPosition == null || !canPlan(record)) {
    return record.plannedDate == null ? record : {...record, plannedDate: null};
  }
  if (Object.hasOwn(record, 'plannedDate') || !history) return record;
  // A legacy reorder can change the rank while keeping the selection.
  const children = new Map();
  for (const row of history.values()) {
    for (const parent of row.parents) children.set(parent, (children.get(parent) ?? 0) + 1);
  }
  let version = record, crossedFork = false;
  let remaining = history.size;
  while (!Object.hasOwn(version, 'plannedDate') && remaining-- > 0) {
    if (version.parents?.length !== 1) return record;
    if (children.get(version.parents[0]) > 1) crossedFork = true;
    version = history.get(version.parents[0]);
    if (!version || !canPlan(version) || version.focusPosition == null) return record;
  }
  if (version.plannedDate == null) return record;
  if (crossedFork && !sharedReviewPlan(record, version, history)) return record;
  return {...record, plannedDate: version.plannedDate};
}

// Only the current alternatives in a complete conflict can cross a fork.
// Each must still carry the same selection from the same explicit revision.
// An unrelated branch with a coincidentally matching date is not evidence.
function sharedReviewPlan(record, source, history) {
  const {tips, incomplete, cyclic} = revisionState(history);
  if (incomplete || cyclic || tips.length < 2 || !tips.some(tip => tip.revision === record.revision)) return false;
  return tips.every(tip => {
    if (tip.focusPosition !== record.focusPosition) return false;
    let row = tip;
    while (row !== source) {
      if (!canPlan(row) || row.focusPosition == null || row.parents.length !== 1) return false;
      if (Object.hasOwn(row, 'plannedDate') && row.plannedDate !== source.plannedDate) return false;
      row = history.get(row.parents[0]);
    }
    return true;
  });
}

export function previousDay(day) {
  if (!validDay(day)) throw Error('Invalid planned date');
  const date = new Date(day);
  date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
}

// A cached index is only a hint until synchronized files have been checked.
// Inside beforeCommit the caller already holds the queue and has recovered.
// Read directly there: index failure must abort the write, never queue a retry.
async function planQuery(repository, options, inCommit) {
  const generation = repository.workspaceGeneration;
  if (!inCommit && repository.needsRefresh) await repository.refreshCachedWorkspace({forPlan: true});
  if (generation !== repository.workspaceGeneration) throw Error('Workspace changed during plan query');
  return inCommit ? repository.request('actionQuery', options) : repository.query(options);
}

export async function planPage(repository, group, {
  day = localDay(), limit = 7, offset = 0, last = false, before, after, inCommit = false
} = {}) {
  if (!validDay(day) || !['today', 'toPlan', 'yesterday', 'earlier'].includes(group) ||
      !Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0) {
    throw Error('Invalid plan page');
  }
  const anchor = before || after;
  if (anchor && (group !== 'today' || last || (before && after) || !Number.isFinite(anchor.focusPosition) ||
      anchor.plannedDate !== day || !anchor.entityId || anchor.workspaceId !== repository.workspaceId)) {
    throw Error('Invalid plan anchor');
  }
  const page = await planQuery(repository, {
    focus: true, planGroup: group, planDate: group === 'earlier' || group === 'yesterday' ? previousDay(day) : day,
    limit, offset, lastFocus: last || Boolean(before),
    ...(anchor ? {anchorPosition: anchor.focusPosition, anchorId: anchor.entityId} : {})
  }, inCommit);
  return before ? {...page, actions: page.actions.slice().reverse()} : page;
}

export async function planNeighbors(repository, action, {day = localDay(), radius = 2, inCommit = false} = {}) {
  if (action.workspaceId !== repository.workspaceId || !action.entityId) throw new RecordChangedError();
  const options = {day, limit: radius, inCommit};
  const [current, left, right] = await Promise.all([
    planQuery(repository, {entityId: action.entityId, limit: 1}, inCommit),
    planPage(repository, 'today', {...options, before: action}),
    planPage(repository, 'today', {...options, after: action})
  ]);
  const row = current.actions[0];
  if (!row || !canPlan(row) || row.revision !== action.revision || row.plannedDate !== day ||
      row.focusPosition !== action.focusPosition) throw new RecordChangedError();
  return {actions: [...left.actions, row, ...right.actions], index: left.actions.length,
    hasBefore: left.hasMore, hasAfter: right.hasMore};
}

// Only current selections are indexed. A ranked legacy head with no day is
// To Plan until handled. Reading never rewrites a revision.
export async function dailyPlan(repository, day = localDay()) {
  if (!validDay(day)) throw Error('Invalid planned date');
  const plan = {day, today: [], toPlan: [], prior: []};
  for (let offset = 0; ; offset += 100) {
    const page = await planQuery(repository, {focus: true, offset, limit: 100});
    for (const action of page.actions) {
      if (!canPlan(action) || action.focusPosition == null) continue;
      if (action.plannedDate == null) plan.toPlan.push(action);
      else if (action.plannedDate === day) plan.today.push(action);
      else if (action.plannedDate < day) plan.prior.push(action);
    }
    if (!page.hasMore) return plan;
  }
}

export async function planToday(repository, action, day = localDay(), owns = () => true) {
  if (!canPlan(action)) throw Error('只有待办或进行中的行动可以加入今天。');
  // Serialize the tail read and append across drawers and windows on this Mac.
  return withRecordChange(`daily-plan:${action.workspaceId}`, async () => {
    if (action.workspaceId !== repository.workspaceId) throw new RecordChangedError();
    if (action.plannedDate === day && action.focusPosition != null) {
      const page = await planQuery(repository, {entityId: action.entityId, limit: 1});
      const existing = page.actions[0];
      if (existing?.revision !== action.revision || !canPlan(existing)) throw new RecordChangedError();
      return {record: existing};
    }
    const {actions} = await planPage(repository, 'today', {day, last: true, limit: 1});
    if (!owns()) return null;
    const tail = actions[0]?.focusPosition ?? 0;
    const focusPosition = tail + 1;
    if (!(focusPosition > tail)) throw Error('无法在今天的计划末尾添加行动。');
    return repository.save({...action, focusPosition, plannedDate: day}, action);
  });
}

export function leaveUnplanned(repository, action) {
  return repository.save({...action, focusPosition: null, plannedDate: null}, action);
}

export function validateAction(record, {fromStorage = false} = {}) {
  if (record.formatVersion !== 1 || record.entityType !== 'action' || !uuid(record.entityId) || !uuid(record.revision) || !uuid(record.workspaceId)) throw Error('Invalid or unsupported action record');
  if (record.deleted !== undefined && typeof record.deleted !== 'boolean') throw Error('Invalid tombstone');
  if (!Array.isArray(record.parents) || record.parents.some(parent => !uuid(parent)) || record.parents.includes(record.revision)) throw Error('Invalid revision parents');
  if (!ACTION_STATES.includes(record.status) || typeof record.description !== 'string' || !record.description.trim()) throw Error('An action needs a description and valid state');
  if (record.focusPosition != null && (!Number.isFinite(record.focusPosition) || !['todo', 'in-progress'].includes(record.status))) throw Error('Invalid focus selection');
  if (record.plannedDate != null && ((!fromStorage && record.focusPosition == null) || !validDay(record.plannedDate))) throw Error('Invalid planned date');
  if (record.initiativeId !== null && (typeof record.initiativeId !== 'string' || !record.initiativeId.trim())) throw Error('Invalid initiative assignment');
  if (record.dueDate !== null && (!/^\d{4}-\d{2}-\d{2}$/.test(record.dueDate) || new Date(record.dueDate).toISOString().slice(0, 10) !== record.dueDate)) throw Error('Invalid due date');
  if (record.waitingOn !== null && typeof record.waitingOn !== 'string') throw Error('Invalid waiting condition');
  if (!Array.isArray(record.sources) || record.sources.some(source => !source || typeof source.path !== 'string' || !safePath(source.path) || typeof source.quote !== 'string' || typeof source.fingerprint !== 'string')) throw Error('Invalid source reference');
  if (typeof record.modifiedAt !== 'string' || !Number.isFinite(Date.parse(record.modifiedAt))) throw Error('Invalid modification time');
  return record;
}
export function isOverdue(action, today = localDay()) {
  return Boolean(action.dueDate && action.dueDate < today && !['completed', 'canceled'].includes(action.status));
}

// Screens can have separate repositories for the same Workspace. Acquire this
// lock before entering any repository queue involved in the change.
const recordOperations = new Map();
export async function withRecordChange(key, operation) {
  if (globalThis.navigator?.locks) return navigator.locks.request(key, operation);
  const previous = recordOperations.get(key) || Promise.resolve();
  const next = previous.catch(() => {}).then(operation);
  recordOperations.set(key, next);
  try { return await next; }
  finally { if (recordOperations.get(key) === next) recordOperations.delete(key); }
}

// The adapter is the file/index boundary. All commits on this device are serialized here.
export class ActionRepository {
  constructor(adapter, {newId = newUUID, now = () => new Date().toISOString(), entityType = 'action', validate = validateAction, onPlanWarnings} = {}) {
    this.onPlanWarnings = onPlanWarnings;
    this.entityType = entityType; this.validate = validate; this.collection = entityType === 'action' ? 'actions' : entityType === 'topic' ? 'topics' : entityType === 'candidate' ? 'candidates' : 'initiatives'; this.adapter = adapter; this.newId = newId; this.now = now; this.queue = Promise.resolve(); this.workspaceId = null; this.workspaceGeneration = 0; this.heads = new Map(); this.ready = false;
  }
  serialize(operation) {
    const result = this.queue.then(operation);
    this.queue = result.catch(() => {});
    return result;
  }
  request(cmd, args = {}, timeoutMs) { return this.adapter(cmd, {workspaceId: this.workspaceId, entityType: this.entityType, ...args}, timeoutMs); }
  open(options) { return this.serialize(() => this.#openWorkspace(options)); }
  async #openWorkspace({cached = false, readOnly = false, includeVisible = false, progress = () => {}} = {}) {
    this.ready = false; this.indexedSnapshot = null;
    const workspace = await this.adapter('workspace');
    if (workspace.workspaceId !== this.workspaceId) {
      this.workspaceGeneration++;
      this.fileCache = undefined;
      this.fileStamps = undefined;
      this.parsedFiles = new Map();
      this.heads = new Map();
      this.recoveredHistory = new Map();
      this.conflicts = new Map();
      this.needsRefresh = false;
      this.resolving = null;
    }
    this.workspaceId = workspace.workspaceId;
    this.pendingPlanWarnings = [];
    this.progress = progress;
    if (cached) {
      try { await this.request('actionQuery', {limit: 1}); this.ready = true; this.needsRefresh = true; return {...workspace, warnings: []}; }
      catch (error) {
        if (!indexNeedsRebuild(error)) throw error;
        await this.request('actionIndex', {records: []});
        this.ready = true; this.needsRefresh = true;
        this.progress?.(`Building ${this.collection} index in background…`);
        return {...workspace, warnings: []};
      }
    }
    const recovery = await this.recover({readOnly, includeVisible});
    this.ready = true;
    return {...workspace, ...recovery};
  }
  refreshCachedWorkspace({forPlan = false} = {}) {
    const generation = this.workspaceGeneration;
    return this.serialize(async () => {
      if (generation !== this.workspaceGeneration) throw Error('Workspace changed during cache refresh');
      if (!this.needsRefresh) return {warnings: forPlan ? [] : this.pendingPlanWarnings.splice(0)};
      // This refresh shares the save queue. A lost reply must leave it available for retries.
      const result = await this.recover({timeoutMs: storageReceiptTimeout});
      this.needsRefresh = false;
      if (forPlan && result.warnings.length) {
        if (this.onPlanWarnings) this.onPlanWarnings(result.warnings);
        else this.pendingPlanWarnings.push(...result.warnings);
      }
      return result;
    });
  }
  async recover({readOnly = false, includeVisible = false, linkedInitiativeId, repairEntityId, onRepairError, creationAttempt, entityId = repairEntityId ?? creationAttempt?.entityId, timeoutMs = creationAttempt && storageReceiptTimeout} = {}) {
    const workspace = this.workspaceId, generation = this.workspaceGeneration;
    const checkWorkspace = () => {
      if (generation !== this.workspaceGeneration) throw Error('Workspace changed during record recovery');
    };
    const request = async (cmd, args) => {
      checkWorkspace();
      try { return await this.request(cmd, {...args, workspaceId: workspace}, timeoutMs); }
      finally { checkWorkspace(); }
    };
    // Always inspect the full revision graph for conflicts. Card recovery may repair one record's files.
    const canRepair = id => !readOnly && (!repairEntityId || id === repairEntityId);
    this.progress?.('Reading confirmed revisions…');
    const result = await request('actionFiles', {known: this.fileStamps || {}});
    // A workspace bind can run between the adapter's guard and this continuation.
    checkWorkspace();
    const fileWarnings = result.warnings || [];
    const files = result.stamps ? Object.fromEntries(Object.keys(result.stamps).map(path => [path, result.files[path] ?? this.fileCache?.[path]]).filter(([,text]) => text !== undefined)) : result.files;
    for (const warning of fileWarnings) if (warning.path.endsWith('/')) {
      for (const [path, text] of Object.entries(this.fileCache || {})) if (path.startsWith(warning.path)) files[path] = text;
    }
    this.fileCache = files; this.fileStamps = result.stamps;
    for (const warning of fileWarnings) if (this.fileStamps) delete this.fileStamps[warning.path];
    this.parsedFiles ||= new Map();
    this.progress?.(`Rebuilding ${this.collection}: ${Object.keys(files).length} record files…`);
    const incompatible = new Map();
    const revisions = new Map(), currents = new Map(), warnings = fileWarnings.map(warning => `${warning.path}: ${warning.message}`);
    this.conflicts = new Map();
    const damaged = new Set(fileWarnings.map(warning => warning.path));
    let processed = 0; const fileCount = Object.keys(files).length;
    for (const [path, text] of Object.entries(files)) {
      if (++processed % 50 === 0) {
        this.progress?.(`Indexing ${this.collection}: ${processed}/${fileCount} files`);
        await new Promise(resolve => setTimeout(resolve, 0));
        checkWorkspace();
      }
      try {
        const cached = this.parsedFiles.get(path);
        const parsed = cached?.text === text ? cached.record : JSON.parse(text);
        this.parsedFiles.set(path, {text, record: parsed});
        if (parsed?.entityType !== this.entityType) {
          if (path.startsWith(`${this.collection}/`) || !['action', 'initiative', 'topic', 'candidate'].includes(parsed?.entityType)) throw Error('Unsupported record type; source retained');
          continue;
        }
        const record = this.validate(parsed, {fromStorage: true});
        if (record.workspaceId !== workspace) throw Error('Record belongs to another workspace');
        const revisionPath = `revisions/${record.entityId}/${record.revision}.json`;
        const canonical = path === revisionPath || path === `${this.collection}/${record.entityId}.json`;
        const conflictCopy = path.endsWith('.json') && (path.startsWith(`${this.collection}/`) || path.startsWith(`revisions/${record.entityId}/`));
        if (!canonical && !conflictCopy) throw Error('Record path does not match its ID');
        const history = revisions.get(record.entityId) || new Map();
        if (history.has(record.revision) && JSON.stringify(history.get(record.revision)) !== JSON.stringify(record)) {
          const copies = incompatible.get(record.entityId) || [];
          copies.push(record);
          incompatible.set(record.entityId, copies);
          throw Error('Revision identity has incompatible content');
        }
        // Preserve a current file or Syncthing conflict copy before any repair can replace it.
        if (canRepair(record.entityId) && path !== revisionPath && !Object.hasOwn(files, revisionPath)) {
          await request('actionWrite', {path: revisionPath, text: JSON.stringify(record)});
          checkWorkspace();
        }
        history.set(record.revision, record);
        revisions.set(record.entityId, history);
        if (path === `${this.collection}/${record.entityId}.json`) currents.set(record.entityId, record);
      } catch (error) { checkWorkspace(); damaged.add(path); warnings.push(`${path}: ${error.message}`); }
    }
    const records = [];
    const incomplete = id => [...damaged].some(path => this.#affectsRecord(path, id));
    if (creationAttempt && incomplete(creationAttempt.entityId)) throw Error('Revision history unavailable; retry after storage recovers');
    if (creationAttempt) this.#verifyCreationInput(creationAttempt, revisions.get(creationAttempt.entityId)?.get(creationAttempt.revision));
    for (const [id, history] of revisions) {
      const state = revisionState(history);
      if (incomplete(id) || incompatible.has(id)) state.incomplete = true;
      if (state.incomplete || state.cyclic || state.tips.length !== 1) {
        warnings.push(`${id}: ${state.incomplete ? 'Incomplete revision history' : 'Divergent or cyclic revisions retained; synchronization resolution is required'}`);
        this.conflicts.set(id, {...state, versions: [...history.values()], incompatible: incompatible.get(id)});
        records.push(conflictView(history, state));
        continue;
      }
      const record = state.tips[0];
      if (canRepair(id) && !damaged.has(`${this.collection}/${id}.json`) && (currents.get(id)?.revision !== record.revision || JSON.stringify(currents.get(id)) !== JSON.stringify(record))) {
        try {
          await request('actionWrite', {path: `${this.collection}/${id}.json`, text: JSON.stringify(record)});
        } catch (error) {
          checkWorkspace();
          if (!onRepairError) throw error;
          onRepairError(id, error);
        }
        checkWorkspace();
      }
      records.push(effectivePlan(record, history));
    }
    for (const id of currents.keys()) if (!revisions.has(id)) warnings.push(`${id}: Current record has no committed revision; original retained`);
    if (damaged.size) {
      try {
        for (let offset = 0;; offset += 100) {
          const page = await request('actionQuery', {limit: 100, offset});
          checkWorkspace();
          for (const old of page.actions) if (!revisions.has(old.entityId)) {
            records.push(conflictView(new Map([[old.revision, old]]), {incomplete: true}));
            this.conflicts.set(old.entityId, {incomplete: true, tips: [], versions: [old]});
          }
          if (!page.hasMore) break;
        }
      } catch (error) { checkWorkspace(); if (!indexNeedsRebuild(error)) throw error; }
    }
    const visible = records.filter(record => !record.deleted);
    const snapshot = rows => JSON.stringify([...rows].sort((a,b) => a.entityId.localeCompare(b.entityId)));
    const desiredSnapshot = snapshot(visible);
    if (creationAttempt || this.indexedSnapshot !== desiredSnapshot) {
      const previous = await this.#previousIndexRecords(creationAttempt, request);
      if (!previous) {
        await request('actionIndex', {records: visible});
        checkWorkspace();
        this.indexedSnapshot = desiredSnapshot;
      } else {
        const desired = new Map(visible.map(record => [record.entityId, record]));
        const ids = repairEntityId ? [repairEntityId] : new Set([...desired.keys(), ...previous.keys()]);
        for (const id of ids) {
          const old = previous.get(id), record = desired.get(id);
          const unchanged = creationAttempt
            ? canonicalRecordJSON(old) === canonicalRecordJSON(record) : JSON.stringify(old) === JSON.stringify(record);
          if (unchanged) continue;
          try {
            await request('actionIndex', {record: record || {entityId: id, deleted: true}});
          } catch (error) {
            checkWorkspace();
            if (!onRepairError || indexNeedsRebuild(error)) throw error;
            onRepairError(id, error);
            continue;
          }
          if (record) previous.set(id, record);
          else previous.delete(id);
        }
        checkWorkspace();
        // Unrelated or failed row updates remain eligible for a subsequent repair.
        this.indexedSnapshot = repairEntityId || onRepairError ? snapshot(previous.values()) : desiredSnapshot;
      }
    }
    this.recoveredHistory = revisions;
    this.heads = new Map(records.map(record => [record.entityId, record.revision]));
    this.progress?.(`${this.collection} index ready`);
    if (linkedInitiativeId) {
      const members = visible.filter(record => record.initiativeId === linkedInitiativeId)
        .sort((a, b) => a.entityId.localeCompare(b.entityId));
      return {warnings, members};
    }
    if (entityId) {
      const current = records.find(record => record.entityId === entityId);
      if (creationAttempt) return {warnings, current, committed: revisions.get(entityId)?.has(creationAttempt.revision) || false};
      // A scoped repair may deliberately leave other durable rows ahead of the index.
      return {warnings, current, visible};
    }
    // A concurrent index rebuild can still publish an older snapshot after this scan.
    return includeVisible ? {warnings, visible, incomplete} : {warnings};
  }
  async #previousIndexRecords(creationAttempt, request) {
    if (!this.indexedSnapshot && !creationAttempt) return null;
    const cached = JSON.parse(this.indexedSnapshot || '[]');
    const previous = new Map(cached.map(record => [record.entityId, record]));
    if (!creationAttempt) return previous;

    // A lost reply can leave the cached row stale. After reopening there is no
    // snapshot, so compare the live index before deciding which rows need repair.
    const filter = this.indexedSnapshot ? {entityId: creationAttempt.entityId} : {};
    previous.delete(creationAttempt.entityId);
    try {
      for (let offset = 0;; offset += 100) {
        const page = await request('actionQuery', {...filter, limit: 100, offset});
        for (const row of page.actions) previous.set(row.entityId, row);
        if (!page.hasMore) break;
      }
    } catch (error) {
      if (indexNeedsRebuild(error)) return null;
      throw error;
    }
    return previous;
  }
  async query(options = {}) {
    if (!this.ready) throw Error('Workspace is not ready; reopen it');
    const generation = this.workspaceGeneration;
    const checkWorkspace = () => {
      if (generation !== this.workspaceGeneration) throw Error('Workspace changed during record query');
    };
    try {
      const page = await this.request('actionQuery', options);
      checkWorkspace();
      for (const record of page.actions) if (!this.heads.has(record.entityId)) this.heads.set(record.entityId, record.revision);
      return page;
    }
    catch (error) {
      checkWorkspace();
      if (!indexNeedsRebuild(error)) throw error;
      await this.serialize(() => {
        checkWorkspace();
        this.indexedSnapshot = null;
        return this.recover();
      });
      checkWorkspace();
      const page = await this.request('actionQuery', options);
      checkWorkspace();
      return page;
    }
  }
  #affectsRecord(path, id) {
    const revisions = `revisions/${id}/`, current = `${this.collection}/${id}`;
    return path.startsWith(revisions) || path.startsWith(current) ||
      (path.endsWith('/') && (revisions.startsWith(path) || current.startsWith(path)));
  }

  #verifyCreationInput(attempt, record) {
    if (['action', 'topic'].includes(this.entityType) && record && canonicalRecordJSON(record) !== canonicalRecordJSON(attempt)) {
      throw Error('Saved revision does not match the creation attempt');
    }
  }

  async creationCommitted(attempt) {
    if (attempt.workspaceId !== this.workspaceId) throw Error('Workspace changed; reopen the draft');
    const {files, warnings = []} = await this.request('actionFiles', {workspaceId: attempt.workspaceId}, storageReceiptTimeout);
    const path = `revisions/${attempt.entityId}/${attempt.revision}.json`;
    if (Object.hasOwn(files, path)) {
      const record = this.validate(JSON.parse(files[path]), {fromStorage: true});
      if (record.workspaceId !== attempt.workspaceId || record.entityId !== attempt.entityId ||
          record.revision !== attempt.revision) throw Error('Unexpected record identity');
      this.#verifyCreationInput(attempt, record);
      return true;
    }
    if (warnings.some(warning => this.#affectsRecord(warning.path, attempt.entityId))) {
      throw Error('Revision history unavailable; retry after storage recovers');
    }
    return false;
  }

  async restoreCreationSources(attempt, sources) {
    if (!attempt || !await this.creationCommitted(attempt)) return false;
    for (const source of sources) {
      if (source.fingerprint) continue;
      const original = attempt.sources.find(item => item.path === source.path &&
        item.quote === source.quote && item.role === source.role);
      if (original) source.fingerprint = original.fingerprint;
    }
    return true;
  }

  async history(entityId) {
    const {files} = await this.request('actionFiles');
    return Object.entries(files).filter(([path]) => path.startsWith(`revisions/${entityId}/`)).flatMap(([, text]) => {
      try { return [this.validate(JSON.parse(text), {fromStorage: true})]; } catch { return []; }
    });
  }
  // A delayed index rebuild on another connection can hide an unfinished
  // member. Use the records from this recovery for both review and commit.
  async recoverMembers(linkedInitiativeId) {
    const {members} = await this.serialize(() => this.recover({linkedInitiativeId}));
    return members;
  }
  // Only a single, uninterrupted line of revisions can prove link ownership.
  *lineage(record) {
    const history = this.recoveredHistory.get(record.entityId);
    while (record && !record.deleted && !record.syncState) {
      yield record;
      if (record.parents.length !== 1) break;
      record = history?.get(record.parents[0]);
    }
  }
  unchangedSince(record, revision, matches) {
    for (const version of this.lineage(record)) {
      if (!matches(version)) return false;
      if (version.revision === revision) return true;
    }
    return false;
  }
  // A surviving ancestor alone cannot prove that reviewed work moved or ended.
  verifiesRevision(id, revision) {
    const history = this.recoveredHistory?.get(id);
    const conflict = this.conflicts?.get(id);
    return Boolean(history && (!revision || history.has(revision)) && !conflict?.incomplete && !conflict?.cyclic);
  }
  // A placeholder can inherit an old assignment. Incomplete histories must
  // account for both sides of a contradictory revision, in either file order.
  *unresolvedVersions() {
    for (const [id, conflict] of this.conflicts) {
      const uncertain = conflict.incomplete || conflict.cyclic;
      const versions = uncertain ? [...conflict.versions, ...(conflict.incompatible || [])] : conflict.tips;
      yield {id, versions, uncertain};
    }
  }
  async resolve(entityId, fields, reviewedHeads = this.conflicts?.get(entityId)?.tips.map(record => record.revision)) {
    // save() owns the queue; the parent set is checked again inside its serialized operation.
    return this.save(fields, {entityId, workspaceId: this.workspaceId, revision: fields.revision}, null, reviewedHeads || []);
  }
  remove(previous) { return this.save({...previous, deleted: true}, previous); }
  prepare(fields, previous = null, parents = null) {
    if (this.entityType === 'action' && fields.plannedDate != null && !validDay(fields.plannedDate)) throw Error('Invalid planned date');
    if (previous?.entityType === 'action' && !parents) {
      previous = effectivePlan(previous, this.recoveredHistory?.get(previous.entityId));
    }
    const focusPosition = this.entityType === 'action' && !fields.deleted && ['todo', 'in-progress'].includes(fields.status || 'todo')
      ? (Object.hasOwn(fields, 'focusPosition') ? fields.focusPosition : previous?.focusPosition ?? null) : null;
    const plannedDate = focusPosition == null ? null
      : Object.hasOwn(fields, 'plannedDate') ? fields.plannedDate : previous?.plannedDate ?? null;
    return this.validate({
        ...fields,
        formatVersion: 1, entityType: this.entityType, workspaceId: this.workspaceId,
        entityId: previous?.entityId || this.newId(), revision: this.newId(), parents: parents || (previous ? [previous.revision] : []),
        description: (this.entityType === 'initiative' ? fields.title : fields.description || '').trim(), status: fields.status || 'todo', initiativeId: fields.initiativeId?.trim() || null,
        focusPosition, ...(this.entityType === 'action' ? {plannedDate} : {}),
        dueDate: fields.dueDate || null, waitingOn: fields.waitingOn?.trim() || null,
        sources: structuredClone(fields.sources || []), modifiedAt: this.now()
      });
  }
  // A guarded write returns null when its reviewed parent can no longer be verified.
  async saveReviewed(fields, previous, beforeCommit) {
    try { return await this.save(fields, previous, null, false, beforeCommit, {guardRevision: true}); }
    catch (error) {
      if (error instanceof RecordChangedError) return null;
      throw error;
    }
  }
  save(fields, previous = null, retry = null, resolution = false, beforeCommit, recoveryOptions) {
    const generation = this.workspaceGeneration;
    return this.serialize(async () => {
      if (!this.ready) throw Error('Workspace is not ready; reopen it');
      if (generation !== this.workspaceGeneration || (previous && previous.workspaceId !== this.workspaceId) || (retry && retry.workspaceId !== this.workspaceId)) throw Error('Workspace changed; reopen the action');
      if (previous || this.needsRefresh) await this.recover(recoveryOptions); this.needsRefresh = false;
      this.resolving = null;
      if (resolution) {
        const conflict = this.conflicts?.get(previous.entityId);
        if (!conflict || conflict.incomplete || conflict.cyclic) throw Error('Wait for complete valid history before resolving');
        this.resolving = conflict.tips.map(record => record.revision);
        if (JSON.stringify([...resolution].sort()) !== JSON.stringify([...this.resolving].sort())) throw Error('Conflict changed; refresh and review all versions again');
      }
      if (previous && this.conflicts?.has(previous.entityId) && !this.resolving) {
        if (recoveryOptions?.guardRevision) throw new RecordChangedError();
        throw Error('Resolve synchronization conflict before editing');
      }
      if (previous && !this.heads.has(previous.entityId)) await this.query({entityId: previous.entityId, limit: 1});
      if (!resolution && !retry && previous && this.heads.get(previous.entityId) !== previous.revision) throw new RecordChangedError();
      const record = retry || this.prepare(fields, previous, this.resolving);
      delete record.syncState; this.resolving = null;
      this.validate(record);
      if (beforeCommit) await beforeCommit(record, previous);
      return this.#writeRecord(record, recoveryOptions?.timeoutMs, recoveryOptions);
    });
  }

  // The private draft owns the revision until the form receives its successful receipt.
  saveCreation(fields, attempt, remember, beforeCommit) {
    const workspace = this.workspaceId;
    return this.serialize(async () => {
      if (!this.ready || workspace !== this.workspaceId || (attempt && attempt.workspaceId !== workspace)) {
        throw Error('Workspace changed; reopen the draft');
      }
      const create = async () => {
        if (this.needsRefresh) await this.recover({timeoutMs: storageReceiptTimeout});
        this.needsRefresh = false;
        const record = this.prepare(fields);
        if (beforeCommit) await beforeCommit(record, null);
        remember(record);
        return this.#writeRecord(record, storageReceiptTimeout);
      };
      if (!attempt) return create();

      this.validate(attempt);
      const {current, committed} = await this.recover({creationAttempt: attempt});
      const edited = this.prepare(fields, attempt, committed ? [attempt.revision] : attempt.parents);
      const changed = Object.keys(fields).some(key => JSON.stringify(edited[key]) !== JSON.stringify(attempt[key]));
      if (this.conflicts.has(attempt.entityId) || current?.deleted) throw Error('Record changed; reopen it before editing');
      if (!changed && committed) return {record: current, recovered: true};
      // An older New Topic draft may even be an unwritten child of a saved Topic.
      // Only explicit Rename may change an existing Topic's name.
      if (this.entityType === 'topic' && current) return create();
      const parent = committed ? attempt.revision : attempt.parents[0];
      if (current?.revision !== parent) throw Error('Record changed; reopen it before editing');

      if (beforeCommit) await beforeCommit(edited, current);
      if (!changed) return this.#writeRecord(attempt, storageReceiptTimeout);
      remember(edited);
      return this.#writeRecord(edited, storageReceiptTimeout);
    });
  }

  async #writeRecord(record, acknowledgementTimeout, recoveryOptions) {
    let revisionSaved = false;
    try {
      const revision = {path: `revisions/${record.entityId}/${record.revision}.json`, text: JSON.stringify(record)};
      if (recoveryOptions?.guardRevision) revision.expectedRevision = record.parents[0];
      const result = await this.request('actionWrite', revision, acknowledgementTimeout);
      if (result?.stale) throw new RecordChangedError();
      revisionSaved = true;
      this.heads.set(record.entityId, record.revision);
      await this.request('actionWrite', {path: `${this.collection}/${record.entityId}.json`, text: JSON.stringify(record)}, acknowledgementTimeout);
      if (record.deleted) await this.recover();
      else {
        await this.request('actionIndex', {record}, acknowledgementTimeout);
        if (this.indexedSnapshot) { const rows = JSON.parse(this.indexedSnapshot).filter(row => row.entityId !== record.entityId); rows.push(record); rows.sort((a,b) => a.entityId.localeCompare(b.entityId)); this.indexedSnapshot = JSON.stringify(rows); }
      }
      return {record, recovered: false};
    } catch (cause) {
      if (cause instanceof RecordChangedError) throw cause;
      // A verified immutable revision is a recoverable commit. Recovery must finish before success.
      if (revisionSaved) {
        try {
          const recovery = await this.recover(acknowledgementTimeout ? {creationAttempt: record} : recoveryOptions);
          if (acknowledgementTimeout && (!recovery.committed || recovery.current.deleted || this.conflicts.has(record.entityId))) {
            throw Error('Creation could not be verified');
          }
          return {record: recovery.current ?? record, recovered: true, warnings: recovery.warnings};
        } catch (recoveryError) { cause = Error(`${cause.message}; recovery pending: ${recoveryError.message}`); }
      }
      const error = Error(`${revisionSaved ? 'Revision saved; recovery pending' : 'Not saved'}: ${cause.message}`);
      error.record = record; error.revisionSaved = revisionSaved; throw error;
    }
  }
}
