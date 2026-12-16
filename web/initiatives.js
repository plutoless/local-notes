import {ActionRepository, validateAction, withRecordChange, storageReceiptTimeout} from './actions.js';
export const INITIATIVE_STATES = ['active', 'later', 'ended'];
export function validateInitiative(record) {
  validateAction({...record, entityType: 'action', status: 'todo'});
  if (record.entityType !== 'initiative' || !INITIATIVE_STATES.includes(record.status) || typeof record.title !== 'string' || !record.title.trim() || typeof record.goal !== 'string' || typeof record.progress !== 'string') throw Error('Invalid initiative');
  if (record.sources.some(source => !['working-note', 'reference'].includes(source.role))) throw Error('Invalid note role');
  return record;
}
export class InitiativeRepository extends ActionRepository {
  constructor(adapter, options = {}) { super(adapter, {...options, entityType: 'initiative', validate: validateInitiative}); }
  async actionDestination({workspaceId, initiativeId}) {
    if (this.workspaceId !== workspaceId) throw Error('Workspace changed; reopen the Action');
    // A committed revision can precede both the current file and the index.
    const {current} = await this.serialize(() =>
      this.recover({repairEntityId: initiativeId, timeoutMs: storageReceiptTimeout}));
    if (this.workspaceId !== workspaceId) throw Error('Workspace changed; reopen the Action');
    if (!current || current.deleted) return {state: 'unavailable', title: current?.title};
    if (current.syncState) return {state: 'conflicted', title: current.title};
    return {state: current.status === 'ended' ? 'ended' : 'eligible', title: current.title};
  }
}
export async function allRecords(repository, filter = {}) {
  const records = [];
  for (let offset = 0; ; offset += 50) {
    const page = await repository.query({...filter, limit: 50, offset}); records.push(...page.actions);
    if (!page.hasMore) return records;
  }
}
export const unfinished = action => !['completed', 'canceled'].includes(action.status);
export class InitiativeDestinationError extends Error {
  constructor(initiativeId, {title, state = 'unavailable'} = {}, cause) {
    super(state === 'ended' ? 'Cannot assign to an ended Initiative' : 'Initiative destination is unavailable', {cause});
    this.initiativeId = initiativeId;
    this.title = title;
    this.state = state;
  }
}
async function requireActionDestination(repository, fields) {
  let destination;
  try { destination = await repository.actionDestination(fields); }
  catch (cause) {
    if (repository.workspaceId !== fields.workspaceId) throw cause;
    throw new InitiativeDestinationError(fields.initiativeId, undefined, cause);
  }
  if (destination.state !== 'eligible') throw new InitiativeDestinationError(fields.initiativeId, destination);
}
function changesAssignment(fields, previous) {
  const destination = fields.initiativeId?.trim() || null;
  return !previous || destination !== previous.initiativeId ||
    (destination && !unfinished(previous) && unfinished(fields));
}
export async function validateActionAssignment(repository, fields, previous) {
  if (fields.initiativeId && changesAssignment(fields, previous)) await requireActionDestination(repository, fields);
}
export function withInitiativeActionChange(workspaceId, initiativeId, operation) {
  return withRecordChange(`initiative-actions:${workspaceId}:${initiativeId}`, operation);
}

// Hold the same lock as ending and Candidate confirmation before entering
// the Action queue. Only writes need a check, never a recovered receipt.
export function saveActionAssignment(actions, initiatives, fields, {previous, attempt, remember = () => {}, checkWorkspace} = {}) {
  const workspaceId = actions.workspaceId;
  const destination = fields.initiativeId?.trim() || null;
  const reassigning = previous && !attempt && changesAssignment(fields, previous);
  const beforeCommit = async (record, base) => {
    checkWorkspace?.();
    await validateActionAssignment(initiatives, record, base);
    checkWorkspace?.();
    // The immutable write can succeed without returning its acknowledgement.
    if (reassigning) remember(record);
  };
  const save = () => {
    checkWorkspace?.();
    if (actions.workspaceId !== workspaceId) throw Error('Workspace changed; reopen the Action');
    return attempt || !previous
      ? actions.saveCreation(fields, attempt, remember, beforeCommit)
      : actions.save(fields, previous, null, false, beforeCommit, reassigning ? {timeoutMs: storageReceiptTimeout} : undefined);
  };
  return destination ? withInitiativeActionChange(workspaceId, destination, save) : save();
}

export class EndingReviewError extends Error {
  constructor(message = 'Actions changed; review unfinished actions again', actionId) {
    super(message);
    this.actionId = actionId;
  }
}
export class EndingConflictError extends EndingReviewError {
  constructor(actionId) { super('Resolve synchronization conflict before ending', actionId); }
}
export function endInitiative(repository, actions, initiative, decisions, fields = initiative, onActionCommitted = () => {},
    saveInitiative = values => repository.save(values, initiative)) {
  // Opposite transfers must acquire their source and destinations in the same order.
  const ids = new Set([initiative.entityId]);
  for (const decision of Object.values(decisions)) {
    if (decision?.kind === 'move' && decision.target) ids.add(decision.target);
  }
  const finish = () => finishEnding(repository, actions, initiative, decisions, fields, onActionCommitted, saveInitiative);
  const locked = [...ids].sort().reduceRight((next, id) =>
    () => withInitiativeActionChange(initiative.workspaceId, id, next), finish);
  return locked();
}
async function finishEnding(repository, actions, initiative, decisions, fields, onActionCommitted, saveInitiative) {
  const requiredRevisions = new Map(Object.entries(decisions).map(([id, decision]) => [id, decision?.revision]));
  async function remaining() {
    const members = await actions.recoverMembers(initiative.entityId);
    for (const {id, versions, uncertain} of actions.unresolvedVersions()) {
      if ((uncertain && Object.hasOwn(decisions, id)) || versions.some(action => !action.deleted && action.initiativeId === initiative.entityId && unfinished(action))) {
        throw new EndingConflictError(id);
      }
    }
    for (const [id, revision] of requiredRevisions) {
      if (!actions.verifiesRevision(id, revision)) throw new EndingReviewError(undefined, id);
    }
    return members.filter(action => !action.syncState && unfinished(action));
  }
  const reviewed = await remaining();
  const destinations = new Set();
  for (const action of reviewed) {
    const decision = decisions[action.entityId];
    if (!decision || !['completed', 'canceled', 'independent', 'move'].includes(decision.kind)) throw new EndingReviewError('Choose how to handle every unfinished action');
    if (action.syncState || decision.revision !== action.revision) throw new EndingReviewError(undefined, action.entityId);
    if (decision.kind === 'move') {
      if (!decision.target || decision.target === initiative.entityId) throw new EndingReviewError('Choose an active or later destination initiative');
      destinations.add(decision.target);
    }
  }
  for (const initiativeId of destinations) {
    await requireActionDestination(repository, {workspaceId: initiative.workspaceId, initiativeId});
  }
  // save rechecks this exact parent inside its queue, including membership and status.
  for (const action of reviewed) {
    const decision = decisions[action.entityId];
    const fields = {...action};
    if (['completed', 'canceled'].includes(decision.kind)) fields.status = decision.kind;
    else fields.initiativeId = decision.kind === 'move' ? decision.target : null;
    const result = await actions.saveReviewed(fields, action,
      (record, previous) => validateActionAssignment(repository, record, previous));
    if (!result) {
      const changed = new EndingReviewError(undefined, action.entityId);
      try { await actions.serialize(() => actions.recover()); }
      catch (cause) { changed.cause = cause; throw changed; }
      if (actions.conflicts.has(action.entityId)) throw new EndingConflictError(action.entityId);
      throw changed;
    }
    requiredRevisions.set(action.entityId, result.record.revision);
    onActionCommitted(result.record);
  }
  if ((await remaining()).length) throw new EndingReviewError();
  return saveInitiative({...fields, status: 'ended'});
}
export function fingerprint(text) {
  let hash = 2166136261;
  for (const byte of new TextEncoder().encode(text)) hash = Math.imul(hash ^ byte, 16777619) >>> 0;
  return `fnv1a32:${hash.toString(16).padStart(8, '0')}`;
}
async function readOriginalSource(source, read) {
  try {
    const {text} = await read(source.path);
    if (fingerprint(text) === source.fingerprint) return {state: 'available', path: source.path};
    return {state: 'changed', path: source.path};
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    return {state: 'unavailable', path: null};
  }
}
export async function sourceState(source, read, list) {
  const original = await readOriginalSource(source, read);
  if (original) return original;

  const unavailable = {state: 'unavailable', path: null};
  try {
    const inventory = await list();
    const notes = Array.isArray(inventory) ? inventory : inventory.notes;
    const matchesEvidence = text => text.includes(source.quote) && fingerprint(text) === source.fingerprint;
    let candidate = null, complete = inventory.complete !== false;
    // Metadata and fingerprints may both be stale after an external replacement.
    for (const {path} of notes) {
      if (path === source.path) continue;
      try {
        if (!matchesEvidence((await read(path)).text)) continue;
      } catch (error) {
        if (error?.code !== 'ENOENT') complete = false;
        continue;
      }
      if (candidate && candidate !== path) return {state: 'ambiguous', path: null};
      candidate = path;
    }
    if (!complete || !candidate) return unavailable;
    // Either location can change during the scan. Verify both before offering repair.
    if (!matchesEvidence((await read(candidate)).text)) return unavailable;
    return await readOriginalSource(source, read) ?? {state: 'moved', path: candidate};
  } catch {
    return unavailable;
  }
}
// Moving in the app updates every confirmed reference, preserving action and initiative IDs.
export async function moveReferences(repositories, from, to, workspaceId = repositories[0]?.workspaceId) {
  for (const repository of repositories) {
    const checkWorkspace = () => {
      if (repository.workspaceId !== workspaceId) throw Error('Workspace changed during link repair');
    };
    await repository.serialize(() => {
      checkWorkspace();
      return repository.recover();
    });
    checkWorkspace();
    for (const record of await allRecords(repository)) {
      checkWorkspace();
      if (record.sources.some(source => source.path === from)) await repository.save({...record, sources: record.sources.map(source => source.path === from ? {...source, path: to} : source)}, record);
    }
  }
}
