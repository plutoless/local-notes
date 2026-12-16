import {ActionRepository, validateAction, withRecordChange} from './actions.js';
export const INITIATIVE_STATES = ['active', 'later', 'ended'];
export function validateInitiative(record) {
  validateAction({...record, entityType: 'action', status: 'todo'});
  if (record.entityType !== 'initiative' || !INITIATIVE_STATES.includes(record.status) || typeof record.title !== 'string' || !record.title.trim() || typeof record.goal !== 'string' || typeof record.progress !== 'string') throw Error('Invalid initiative');
  if (record.sources.some(source => !['working-note', 'reference'].includes(source.role))) throw Error('Invalid note role');
  return record;
}
export class InitiativeRepository extends ActionRepository {
  constructor(adapter, options = {}) { super(adapter, {...options, entityType: 'initiative', validate: validateInitiative}); }
}
export async function allRecords(repository, filter = {}) {
  const records = [];
  for (let offset = 0; ; offset += 50) {
    const page = await repository.query({...filter, limit: 50, offset}); records.push(...page.actions);
    if (!page.hasMore) return records;
  }
}
export const unfinished = action => !['completed', 'canceled'].includes(action.status);
export class EndedInitiativeError extends Error {}
export async function validateActionAssignment(repository, fields, previous) {
  if (!fields.initiativeId) return;
  const reopening = previous && !unfinished(previous) && unfinished(fields);
  if (!reopening && fields.initiativeId === previous?.initiativeId) return;
  if (reopening) {
    // An Initiative revision can be durable before its index update completes.
    await repository.serialize(() => repository.recover());
  }
  const [target] = (await repository.query({entityId: fields.initiativeId, limit: 1})).actions;
  if (reopening && target?.status === 'ended') throw new EndedInitiativeError('Cannot reopen an Action in an ended Initiative');
  if (!target || target.status === 'ended' || (reopening && target.syncState)) throw Error('请选择进行中或以后再做的事项。');
}
export function withInitiativeActionChange(workspaceId, initiativeId, operation) {
  return withRecordChange(`initiative-actions:${workspaceId}:${initiativeId}`, operation);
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
  return withInitiativeActionChange(initiative.workspaceId, initiative.entityId,
    () => finishEnding(repository, actions, initiative, decisions, fields, onActionCommitted, saveInitiative));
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
  for (const action of reviewed) {
    const decision = decisions[action.entityId];
    if (!decision || !['completed', 'canceled', 'independent', 'move'].includes(decision.kind)) throw new EndingReviewError('Choose how to handle every unfinished action');
    if (action.syncState || decision.revision !== action.revision) throw new EndingReviewError(undefined, action.entityId);
    if (decision.kind === 'move') {
      const target = (await allRecords(repository)).find(item => item.entityId === decision.target && item.status !== 'ended' && item.entityId !== initiative.entityId);
      if (!target) throw new EndingReviewError('Choose an active or later destination initiative');
    }
  }
  // save rechecks this exact parent inside its queue, including membership and status.
  for (const action of reviewed) {
    const decision = decisions[action.entityId];
    const fields = {...action};
    if (['completed', 'canceled'].includes(decision.kind)) fields.status = decision.kind;
    else fields.initiativeId = decision.kind === 'move' ? decision.target : null;
    const result = await actions.saveReviewed(fields, action);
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
// Link repair scans Actions before Candidates. A new Action must not slip between those scans.
export function withNoteLinkChange(workspaceId, operation) {
  return withRecordChange(`note-links:${workspaceId}`, operation);
}
// Persist identities and evidence, without copying Note text into the local repair intent.
const linkIdentity = source => fingerprint(JSON.stringify([source.fingerprint, source.quote]));
export function captureNoteMove(repositories, from, to, workspaceId) {
  return withNoteLinkChange(workspaceId, () => captureReferences(repositories, from, to, workspaceId));
}
async function captureReferences(repositories, from, to, workspaceId) {
  const links = {action: {}, candidate: {}}, unavailable = [];
  const capture = record => {
    const evidence = record.sources.filter(source => source.path === from).map(linkIdentity);
    if (evidence.length) links[record.entityType][record.entityId] = evidence;
  };
  const pending = [], written = new Set();
  for (const repository of repositories) {
    try {
      if (!repository.ready || repository.workspaceId !== workspaceId) await repository.open({readOnly: true});
      else await repository.serialize(() => repository.recover({readOnly: true}));
      if (repository.workspaceId !== workspaceId) throw Error('Workspace changed during link capture');
      const records = await allRecords(repository);
      if (repository.workspaceId !== workspaceId) throw Error('Workspace changed during link capture');
      for (const record of records) {
        if (record.entityType === 'action') written.add(record.entityId);
        if (record.syncState) continue;
        capture(record);
        if (record.review?.state === 'pending' && record.review.target?.entityType === 'action') pending.push(record);
      }
    } catch {
      // A failed index lookup must not prevent the Note itself from moving.
      unavailable.push(repository.entityType);
    }
  }
  // Confirmation can commit after the snapshot and before the Note move.
  for (const candidate of pending) {
    const {target} = candidate.review;
    if (written.has(target.entityId)) continue;
    // Earlier moves may have updated only the pending evidence so far.
    capture({...target, sources: target.sources.map((source, i) => ({...source, path: candidate.sources[i]?.path}))});
  }
  return {workspaceId, from, to, links, unavailable};
}

export function moveReferences(repositories, from, to, workspaceId = repositories[0]?.workspaceId, intent) {
  return withNoteLinkChange(workspaceId, () => repairReferences(repositories, from, to, workspaceId, intent));
}
async function repairReferences(repositories, from, to, workspaceId, intent) {
  if (intent && (intent.workspaceId !== workspaceId || intent.from !== from || intent.to !== to)) {
    throw Error('Workspace or Note changed during link repair');
  }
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
      if (!record.sources.some(source => source.path === from)) continue;
      const captured = intent?.links[record.entityType];
      const remaining = captured && [...(captured[record.entityId] || [])];
      const sources = record.sources.map(source => {
        if (source.path !== from) return source;
        if (remaining) {
          const index = remaining.indexOf(linkIdentity(source));
          if (index < 0) return source;
          remaining.splice(index, 1);
        }
        return {...source, path: to};
      });
      if (sources.every((source, i) => source === record.sources[i])) continue;
      const updated = {...record, sources};
      const {review} = record;
      if (record.entityType === 'candidate' && review?.state === 'pending' && review.target?.entityType === 'action') {
        // Replay checks for a written revision before changing the receipt target.
        const sourceFingerprints = review.sourceFingerprints.map((source, i) =>
          source.path === from && sources[i] !== record.sources[i] ? {...source, path: to} : source);
        updated.review = {...review, sourceFingerprints};
      }
      await repository.save(updated, record);
    }
  }
}
