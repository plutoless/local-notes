import {ActionRepository, validateAction, withRecordChange, storageReceiptTimeout, newUUID} from './actions.js';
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
// A rename or link edit must not acknowledge earlier work. Only follow the
// uninterrupted history of this progress text, never a different conflict tip.
export function initiativeChanges(record, repository, actions, notes, {includeDualRole = false} = {}) {
  let baseline = record;
  for (const version of repository.lineage(record)) {
    if (version.progress !== record.progress) break;
    baseline = version;
  }
  const since = Date.parse(baseline.modifiedAt);
  const paths = version => new Set(version.sources.filter(source => source.role === 'working-note').map(source => source.path));
  const linked = paths(record), previous = paths(baseline);
  // A working note may also be a reference. Count it locally, but keep
  // reference material out of the default source review.
  if (!includeDualRole) {
    for (const source of record.sources) if (source.role === 'reference') linked.delete(source.path);
  }
  return {
    notes: notes.filter(note => linked.has(note.path) && (!previous.has(note.path) || note.modified > since / 1000))
      .sort((a, b) => b.modified - a.modified || a.path.localeCompare(b.path)),
    actions: actions.filter(action => action.initiativeId === record.entityId && !action.deleted && !action.syncState &&
      Date.parse(action.modifiedAt) > since)
  };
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
// Link repair scans Actions before Candidates. A new Action must not slip between those scans.
export function withNoteLinkChange(workspaceId, operation) {
  return withRecordChange(`note-links:${workspaceId}`, operation);
}
// Persist identities and evidence, without copying Note text into the local repair intent.
export const pendingAction = record => record.review?.state === 'pending' && record.review.target?.entityType === 'action';
const linkIdentity = source => fingerprint(JSON.stringify([
  source.fingerprint, source.quote, source.fragmentId, source.start, source.end, source.role
]));
function capturedLinks(record, from) {
  const evidence = record.sources.filter(source => source.path === from).map(linkIdentity);
  if (evidence.length) return {revision: record.revision, evidence};
}
function repairToken(record, identity, path) {
  const proof = record.noteMove;
  // Normal edits can copy fields, but cannot inherit a repair's parent revision.
  if (record.parents.length === 1 && proof?.parent === record.parents[0] && proof.path === path &&
      typeof proof.token === 'string' && Array.isArray(proof.links) && proof.links.includes(identity)) return proof.token;
}
// A genuine last move cannot authorize an earlier jump to an identical copy.
// Trace this link back to the pending decision that pinned its current target.
export function verifiedCandidateMove(repository, candidate, index) {
  const {target} = candidate.review;
  const approvedPath = target.sources[index].path, identity = linkIdentity(candidate.sources[index]);
  let newer;
  for (const version of repository.lineage(candidate)) {
    const reviewed = version.review?.target;
    if (reviewed?.revision !== target.revision || reviewed.sources[index]?.path !== approvedPath) break;
    const link = version.sources[index];
    if (!link || linkIdentity(link) !== identity || version.review.sourceFingerprints[index]?.path !== link.path) return false;
    if (newer && newer.sources[index].path !== link.path && !repairToken(newer, identity, newer.sources[index].path)) return false;
    newer = version;
  }
  return newer?.sources[index].path === approvedPath;
}
export function captureNoteMove(repositories, from, to, workspaceId, moveToken = () => null,
    {ownsNote = () => true, commit = intent => intent} = {}) {
  return withNoteLinkChange(workspaceId, async () => {
    if (!ownsNote()) return false;
    const intent = await captureReferences(repositories, from, to, workspaceId, moveToken);
    // Publish the acknowledged move before releasing any waiting first writes.
    return ownsNote() && commit(intent);
  });
}
async function captureReferences(repositories, from, to, workspaceId, moveToken) {
  const links = {action: {}, candidate: {}, initiative: {}, topic: {}}, unavailable = [], suggestions = {};
  const previousToken = moveToken(workspaceId, from), destinationToken = moveToken(workspaceId, to);
  let uncertain = false, missingApproval;
  const capture = record => {
    const captured = capturedLinks(record, from);
    if (captured) links[record.entityType][record.entityId] = captured;
    return captured;
  };
  const confirmations = [], written = new Map();
  for (const repository of repositories) {
    try {
      const options = {readOnly: true, includeVisible: true};
      const {visible: records, warnings, incomplete} = !repository.ready || repository.workspaceId !== workspaceId
        ? await repository.open(options) : await repository.serialize(() => repository.recover(options));
      if (repository.workspaceId !== workspaceId) throw Error('Workspace changed during link capture');
      if (repository.entityType === 'candidate' && warnings.length) {
        uncertain = true;
        missingApproval = action => repository.approvalUnavailable(action, incomplete);
      }
      for (const record of records) {
        if (record.syncState) continue;
        if (record.entityType === 'action') written.set(record.entityId, {record, repository});
        if (record.review?.target?.entityType === 'action') {
          // A later rename of a replacement cannot restore missing ownership evidence,
          // even after the original confirmation's receipt has been reconciled.
          const guarded = previousToken && record.review.sourceFingerprints.some((s, i) =>
            record.sources[i].path === from && (s.path !== from || s.moveToken !== previousToken));
          if (guarded || capture(record)) confirmations.push({candidate: record, repository, guarded});
          continue;
        }
        if (!capture(record)) continue;
        if (record.candidateType === 'action' && (!record.review || record.review.decision === 'later')) {
          suggestions[repository.confirmationId(record)] = record.entityId;
        }
      }
    } catch {
      // A failed index lookup must not prevent the Note itself from moving.
      unavailable.push(repository.entityType);
    }
  }
  // A pending write can race the move. A completed Action can be temporarily
  // unreadable. In either case repair still requires an existing revision and
  // an uninterrupted link back to the approved target.
  for (const {candidate, repository, guarded} of confirmations) {
    const {target} = candidate.review;
    const action = written.get(target.entityId);
    if (action && !guarded) continue;
    if (!action && guarded) continue;
    const sources = target.sources.map((source, i) => ({...source, path: candidate.sources[i]?.path}));
    const approval = capturedLinks({...target, sources}, from);
    if (!approval) continue;
    if (guarded) {
      // A merge or missing ancestor cannot establish a later edit. Require a
      // distinct link or an observed removal before following the replacement.
      const {record} = action;
      const remaining = record.sources.filter(source => {
        const identity = linkIdentity(source);
        if (source.path !== from || !approval.evidence.includes(identity)) return true;
        for (const version of action.repository.lineage(record)) {
          if (version.revision === approval.revision) break;
          if (!version.sources.some(link => linkIdentity(link) === identity)) return true;
        }
        return false;
      });
      delete links.action[target.entityId];
      capture({...record, sources: remaining});
      continue;
    }
    // The immutable approval can predate multiple moves. Keep only the path
    // sequence recorded on this same Candidate and decision, newest first.
    approval.paths = {};
    for (const [i, source] of sources.entries()) {
      if (source.path !== from) continue;
      const paths = [], identity = linkIdentity(candidate.sources[i]);
      for (const version of repository.lineage(candidate)) {
        const link = version.sources[i];
        if (version.review?.target?.revision !== target.revision || !link || linkIdentity(link) !== identity) break;
        if (paths.at(-1)?.path !== link.path) paths.push({path: link.path});
        paths.at(-1).token = repairToken(version, identity, link.path);
      }
      approval.paths[linkIdentity(source)] = paths;
    }
    links.action[target.entityId] = approval;
  }
  // Only a previously guarded path needs Candidate ownership to distinguish
  // an older written Action from a confirmation on the replacement.
  let unverified = false;
  if (previousToken) {
    for (const id of Object.keys(links.action)) {
      if (unavailable.includes('candidate') || missingApproval?.(id)) {
        delete links.action[id];
        unverified = true;
      }
    }
  }
  return {workspaceId, from, to, links, unavailable, unverified, partialCandidateCapture: uncertain, suggestions, token: newUUID(), previousToken, destinationToken,
    guardAfterRepair: Boolean(previousToken || uncertain || unavailable.includes('candidate'))};
}

// A suggestion can become a written Action between capture and the physical rename.
// Its predictable ID only locates the decision. Verify its revision and reviewed source.
async function confirmedSinceCapture(repositories, intent, actionId, candidateId) {
  const candidates = repositories.find(repo => repo.entityType === 'candidate');
  if (!candidates || candidates.workspaceId !== intent.workspaceId) throw Error('Workspace changed during link repair');
  const {current} = await candidates.serialize(() => candidates.recover({readOnly: true, repairEntityId: candidateId}));
  if (candidates.workspaceId !== intent.workspaceId) throw Error('Workspace changed during link repair');
  if (!current || current.syncState) throw Error('Candidate history unavailable during link repair');
  const target = current.review?.target;
  if (target?.entityType !== 'action' || target.entityId !== actionId) return;
  const captured = intent.links.candidate[candidateId];
  const sources = target.sources.filter((source, i) => {
    const proof = current.review.sourceFingerprints[i], link = current.sources[i];
    return source.path === intent.from && proof?.path === intent.from && (proof.moveToken ?? null) === (intent.previousToken ?? null) &&
      link?.path === intent.from && proof.fingerprint === link.fingerprint && proof.quote === source.quote &&
      captured.evidence.includes(linkIdentity(link)) && candidates.unchangedSince(current, captured.revision, version =>
        version.sources.some(s => s.path === intent.from && linkIdentity(s) === linkIdentity(link)));
  });
  return capturedLinks({...target, sources}, intent.from);
}

function retainedLink(repository, record, source, captured) {
  const identity = linkIdentity(source);
  const count = captured.evidence.filter(key => key === identity).length;
  if (!count) return false;
  const paths = captured.paths?.[identity] || [{path: source.path}];
  let index = 0, newerToken;
  return repository.unchangedSince(record, captured.revision, version => {
    const matches = path => version.sources.filter(s => s.path === path && linkIdentity(s) === identity).length === count;
    if (!matches(paths[index].path)) {
      // Matching paths alone cannot distinguish a manual detour from a prior move.
      if (!newerToken || newerToken !== paths[index].token || ++index >= paths.length || !matches(paths[index].path)) return false;
    }
    newerToken = repairToken(version, identity, paths[index].path);
    return true;
  });
}

export function moveReferences(repositories, from, to, workspaceId = repositories[0]?.workspaceId, intent) {
  return withNoteLinkChange(workspaceId, () => repairReferences(repositories, from, to, workspaceId, intent));
}
async function repairReferences(repositories, from, to, workspaceId, intent) {
  if (intent && (intent.workspaceId !== workspaceId || intent.from !== from || intent.to !== to)) {
    throw Error('Workspace or Note changed during link repair');
  }
  let guardAfterRepair = intent?.guardAfterRepair;
  for (const repository of repositories) {
    const checkWorkspace = () => {
      if (repository.workspaceId !== workspaceId) throw Error('Workspace changed during link repair');
    };
    const {visible, warnings, incomplete} = await repository.serialize(() => {
      checkWorkspace();
      return repository.recover({includeVisible: true});
    });
    checkWorkspace();
    // Keep the intent retryable if a captured owner disappeared from this scan.
    // An unrelated damaged file must not hold up a move.
    if (intent) {
      const owners = Object.keys(intent.links[repository.entityType]);
      if (repository.entityType === 'action') owners.push(...Object.keys(intent.suggestions));
      if (owners.some(id => incomplete(id) || repository.conflicts.has(id))) {
        throw Error('Linked record history unavailable or in conflict. Retry link repair after recovery');
      }
      if (repository.entityType === 'candidate' && warnings.length) guardAfterRepair = true;
    }
    for (const record of visible) {
      checkWorkspace();
      if (!record.sources.some(source => source.path === from)) continue;
      let captured = intent?.links[record.entityType]?.[record.entityId];
      const suggestion = record.entityType === 'action' && intent?.suggestions?.[record.entityId];
      if (!captured && suggestion) {
        captured = await confirmedSinceCapture(repositories, intent, record.entityId, suggestion);
        checkWorkspace();
      }
      if (intent && !captured) {
        // A confirmation on an uncaptured suggestion can still be waiting in the review queue.
        if (record.candidateType === 'action') {
          guardAfterRepair = true;
          // Warn only when the partial capture actually missed an affected card.
          if (intent.partialCandidateCapture && record.sources.some((source, i) =>
            source.path === from && record.review?.sourceFingerprints[i]?.moveToken !== intent.token)) {
            intent.unverified = true;
          }
        }
        continue;
      }
      const sources = record.sources.map((source, i) => {
        if (source.path !== from) return source;
        // A suggestion may have been confirmed against the replacement after capture.
        if (intent && record.review?.sourceFingerprints[i]?.moveToken === intent.token) return source;
        if (captured && !retainedLink(repository, record, source, captured)) return source;
        return {...source, path: to};
      });
      if (intent && record.candidateType === 'action' &&
          sources.some(source => source.path === from)) guardAfterRepair = true;
      if (sources.every((source, i) => source === record.sources[i])) continue;
      const updated = {...record, sources};
      if (intent && ['action', 'candidate'].includes(record.entityType)) {
        const links = sources.filter((s, i) => s !== record.sources[i]).map(linkIdentity);
        updated.noteMove = {token: intent.token, parent: record.revision, path: to, links};
      }
      const {review} = record;
      if (record.entityType === 'candidate' && review?.target?.entityType === 'action') {
        // The current link tracks the destination guard even after receipt.
        // Only first-write recovery may rebind the immutable approval target.
        const sourceFingerprints = review.sourceFingerprints.map((source, i) =>
          (source.path === from || review.state === 'done') && sources[i] !== record.sources[i]
            ? {...source, path: to, moveToken: intent?.destinationToken || undefined} : source);
        updated.review = {...review, sourceFingerprints};
      }
      await repository.save(updated, record);
    }
  }
  return guardAfterRepair;
}
