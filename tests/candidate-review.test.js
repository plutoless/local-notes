import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile, rename, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {CandidateRepository, CandidateReview, Organization, batchesFor, validateResponse, validateCandidate} from '../web/organization.js';
import {allRecords, endInitiative, captureNoteMove, moveReferences, fingerprint} from '../web/initiatives.js';
import {interruptTopicDecision, isTopicRevision} from './topic-fixture.js';
import {Library} from '../web/library.js';
import {storageFixture} from './action-adapter.js';
const text = 'Evidence for a real next step.';
const batch = batchesFor([{path: 'reference.md', text}])[0];
const response = type => JSON.stringify({candidates: [{type, content: `Suggested ${type}`, placement: 'User chooses', reasoning: 'Quoted evidence', relevance: 'Unknown', sources: [{fragmentId: batch.fragmentId, quote: text}]}]});
async function setup() {
 const f = await storageFixture(); let source = text;
 const adapter = (cmd, args) => cmd === 'read' ? (source === null ? Promise.reject(Error('Missing')) : Promise.resolve({text: source})) : cmd === 'aiAnalyze' ? Promise.resolve({text: response('action').replace(batch.fragmentId, JSON.parse(args.messages[1].content).fragmentId)}) : f.adapter(cmd, args);
 const candidates = new CandidateRepository(adapter); await candidates.open();
 const review = new CandidateReview(adapter, candidates); await review.open();
 const candidate = async type => (await candidates.save({...validateResponse(response(type), batch)[0], status: 'suggested'})).record;
 return {f, adapter, candidates, review, candidate, source(value) {source = value;}};
}
test('individual edited decisions, initiative separation, later state, reference, links, progress and topics', async () => {
 const s = await setup(); try {
 const initiative = await s.candidate('initiative'); await s.review.decide(initiative, 'later', {description: 'Edited undertaking'});
 const target = (await allRecords(s.review.targets.initiative))[0]; assert.equal(target.status, 'later'); assert.equal(target.title, 'Edited undertaking'); assert.equal(target.progress, ''); assert.deepEqual(target.sources, []);
 assert.equal((await allRecords(s.review.targets.action)).length, 0);
 let action = await s.candidate('action'); action = (await s.candidates.save({...action, sources: [...action.sources, {...action.sources[0], path: 'second.md'}]}, action)).record; await s.review.decide(action, 'attach', {targetId: target.entityId, description: 'Edited next step'});
 const confirmed = (await allRecords(s.review.targets.action))[0]; assert.equal(confirmed.description, 'Edited next step'); assert.equal(confirmed.initiativeId, target.entityId); assert.equal(confirmed.sources.length, 2);
 const reference = await s.candidate('action'); await s.review.decide(reference, 'reference', {targetId: target.entityId});
 assert.equal((await allRecords(s.review.targets.action)).length, 1); assert.equal((await allRecords(s.review.targets.initiative))[0].sources[0].role, 'reference');
 await s.review.decide(await s.candidate('progress'), 'confirm', {targetId: target.entityId, description: 'Approved progress'});
 assert.equal((await allRecords(s.review.targets.initiative))[0].progress, 'Approved progress');
 await s.review.decide(await s.candidate('topic'), 'confirm'); assert.equal((await allRecords(s.review.targets.topic)).length, 1);
 for (const type of ['progress', 'relationship']) {
  const hold = await s.review.decide(await s.candidate(type), 'later', {targetId: target.entityId}); assert.equal(hold.review.target, null);
 }
 assert.equal((await allRecords(s.review.targets.initiative))[0].progress, 'Approved progress');
 const held = await s.review.decide(await s.candidate('action'), 'later'); assert.equal(held.review.decision, 'later'); assert.equal(held.review.target, null);
 await s.review.decide(await s.candidate('relationship'), 'confirm', {targetId: target.entityId});
 } finally {await s.f.close();}
});
test('fingerprints block changed, missing and unavailable evidence; ignore and repeated analysis persist after rebuild', async () => {
 const s = await setup(); try {
 const candidate = await s.candidate('action'); s.source('changed'); await assert.rejects(s.review.decide(candidate, 'confirm'), /Source changed/);
 s.source(null); await assert.rejects(s.review.decide(candidate, 'confirm'), /unavailable/);
 await s.review.decide(candidate, 'ignore'); await s.f.removeIndex(); await s.candidates.open(); await s.review.open();
 const org = new Organization(s.adapter, s.candidates); s.source(text); await org.preview(['reference.md']); await org.run();
 assert.equal((await allRecords(s.candidates)).length, 1); const ignored = (await allRecords(s.candidates))[0]; assert.equal(ignored.review.decision, 'ignore'); assert.equal(ignored.review.sourceFingerprints[0].fingerprint, batch.fingerprint); assert.ok(ignored.review.targetFingerprint);
 s.source(text + ' relevant change'); await org.preview(['reference.md']); await org.run(); assert.equal((await allRecords(s.candidates)).length, 2);
 assert.equal((await allRecords(s.review.targets.action)).length, 0);
 } finally {await s.f.close();}
});
test('committed intent survives termination before target, repeated clicks and after-target interruption without duplicates', async () => {
 const s = await setup(); try {
 const candidate = await s.candidate('action');
 s.f.fail((cmd, args) => cmd === 'actionWrite' && args.path.startsWith('revisions/') && JSON.parse(args.text).entityType === 'action');
 await assert.rejects(s.review.decide(candidate, 'confirm'), /Not saved/);
 assert.equal((await allRecords(s.candidates))[0].review.state, 'pending');
 await s.f.removeIndex(); const reopened = new CandidateRepository(s.adapter); await reopened.open(); const review = new CandidateReview(s.adapter, reopened); await review.open(); await review.recover();
 await Promise.all([review.decide(candidate, 'confirm'), review.decide(candidate, 'confirm')]); assert.equal((await allRecords(review.targets.action)).length, 1);
 const second = await s.candidate('action');
 s.f.fail((cmd, args) => cmd === 'actionWrite' && JSON.parse(args.text).review?.state === 'done');
 await assert.rejects(s.review.decide(second, 'confirm'), /Not saved/);
 await s.candidates.open(); await s.review.open(); await s.review.recover(); assert.equal((await allRecords(s.review.targets.action)).length, 2);
 const action = (await allRecords(s.review.targets.action))[0]; await s.review.targets.action.save({...action, status: 'completed'}, action); await s.review.recover(); assert.equal((await allRecords(s.review.targets.action)).find(a => a.entityId === action.entityId).status, 'completed');
 } finally {await s.f.close();}
});
test('two-device review and target disagreements retain branches through rebuild and require conflict resolution', async () => {
 const s = await setup(); try {
 const candidate = await s.candidate('initiative');
 const device = new CandidateRepository(s.adapter); await device.open(); const other = new CandidateReview(s.adapter, device); await other.open();
 await s.review.decide(candidate, 'confirm');
 const committed = (await allRecords(s.candidates))[0];
 // An offline peer commits its own decision based on the same reviewed parent.
 const fork = {...committed, revision: crypto.randomUUID(), parents: [candidate.revision], review: {...committed.review, decision: 'ignore', target: null}};
 await s.adapter('actionWrite', {workspaceId: candidate.workspaceId, path: `revisions/${candidate.entityId}/${fork.revision}.json`, text: JSON.stringify(fork)});
 await s.f.removeIndex(); await device.open(); assert.equal(device.conflicts.get(candidate.entityId).tips.length, 2); await assert.rejects(other.decide(candidate, 'ignore'), /conflict/);
 const repo = s.review.targets.initiative; const target = (await allRecords(repo))[0]; const divergent = {...target, revision: crypto.randomUUID(), parents: [target.revision], progress: 'Peer progress'};
 await repo.save({...target, progress: 'Local progress'}, target); await s.adapter('actionWrite', {workspaceId: target.workspaceId, path: `revisions/${target.entityId}/${divergent.revision}.json`, text: JSON.stringify(divergent)});
 await repo.open(); assert.equal(repo.conflicts.get(target.entityId).tips.length, 2);
 assert.equal((await allRecords(repo)).length, 1);
 const org = new Organization((cmd,args) => cmd === 'aiAnalyze' ? Promise.resolve({text: response('initiative')}) : s.adapter(cmd,args), device);
 await org.preview(['reference.md']); await org.run(); assert.equal((await allRecords(device)).length, 1);
 } finally {await s.f.close();}
});

test('invalid synchronized approval intents are rejected before replay', async () => {
 const s = await setup(); try {
  const candidate = await s.candidate('action');
  const confirmed = await s.review.decide(candidate, 'confirm');
  assert.throws(() => validateCandidate({...confirmed, review: {...confirmed.review, decision: 'ignore'}}), /Decision/);
  assert.throws(() => validateCandidate({...confirmed, review: {...confirmed.review, sourceFingerprints: [{}]}}), /evidence/);
  assert.throws(() => validateCandidate({...confirmed, review: {...confirmed.review, target: {...confirmed.review.target, entityId: crypto.randomUUID()}}}), /association/);
  assert.throws(() => validateCandidate({...confirmed, review: {...confirmed.review, target: {...confirmed.review.target, entityId: crypto.randomUUID(), parents: [crypto.randomUUID()]}}}), /association/);
  const held = await s.review.decide(await s.candidate('progress'), 'later', {description: 'Edited held progress'});
  assert.equal(held.review.suggestion, 'Edited held progress');
  await s.candidates.open(); assert.equal((await allRecords(s.candidates)).find(c => c.entityId === held.entityId).review.suggestion, 'Edited held progress');
 } finally {await s.f.close();}
});

test('rename and repeated analysis recognize a processed candidate by content fingerprints', async () => {
 const s = await setup(); try {
  const candidate = await s.candidate('action'); await s.review.decide(candidate, 'ignore');
  await moveReferences([s.candidates], 'reference.md', 'renamed.md');
  const adapter = (cmd, args) => cmd === 'aiAnalyze' ? Promise.resolve({text: response('action').replace(batch.fragmentId, JSON.parse(args.messages[1].content).fragmentId)}) : s.adapter(cmd, args);
  const org = new Organization(adapter, s.candidates); await org.preview(['renamed.md']); await org.run();
  assert.equal((await allRecords(s.candidates)).length, 1);
 } finally {await s.f.close();}
});

test('an ended destination keeps the edited Action Candidate open for a new decision', async () => {
 const s = await setup();
 try {
  const initiatives = s.review.targets.initiative;
  const active = (await initiatives.save({title: 'Closed project', goal: '', progress: '', status: 'active', sources: []})).record;
  const initiative = (await endInitiative(initiatives, s.review.targets.action, active, {})).record;
  // The local index can still offer the older Active revision.
  await s.adapter('actionIndex', {workspaceId: active.workspaceId, entityType: 'initiative', record: active});
  const candidate = await s.candidate('action');
  await assert.rejects(s.review.decide(candidate, 'attach', {
   description: 'Reviewed next step', targetId: initiative.entityId
  }), /Closed project/);
  await s.candidates.open();
  assert.equal((await allRecords(s.candidates))[0].revision, candidate.revision);
  assert.deepEqual(await allRecords(s.review.targets.action), []);
 } finally { await s.f.close(); }
});

test('a queued first Action write rechecks a newly durable Ended Initiative', async () => {
 const s = await setup();
 try {
  const repo = s.review.targets.initiative;
  const initiative = (await repo.save({title: 'Changed during review', goal: '', progress: '', status: 'active', sources: []})).record;
  const candidate = await s.candidate('action');
  const ended = repo.prepare({...initiative, status: 'ended'}, initiative);
  // Open the Action store from its local index. Its queued first save must refresh
  // the files. Deliver a peer revision during that refresh, after evidence review.
  let intentPersisted = false, reviewedPendingEvidence = false, delivered = false;
  const adapter = async (cmd, args) => {
   if (cmd === 'read' && intentPersisted) reviewedPendingEvidence = true;
   if (!delivered && reviewedPendingEvidence && cmd === 'actionFiles' && args.entityType === 'action') {
    await s.adapter('actionWrite', {workspaceId: ended.workspaceId, path: `revisions/${ended.entityId}/${ended.revision}.json`, text: JSON.stringify(ended)});
    delivered = true;
   }
   const result = await s.adapter(cmd, args);
   if (cmd === 'actionWrite' && args.path.startsWith('candidates/') && JSON.parse(args.text).review?.state === 'pending') intentPersisted = true;
   return result;
  };
  const candidates = new CandidateRepository(adapter); await candidates.open();
  const review = new CandidateReview(adapter, candidates); await review.open();
  await review.targets.action.open({cached: true});
  await assert.rejects(review.decide(candidate, 'attach', {targetId: initiative.entityId, description: 'Edited intent'}), /Changed during review/);
  assert.equal(delivered, true);
  await candidates.open();
  const [pending] = await allRecords(candidates);
  assert.equal(pending.review.state, 'pending');
  assert.equal(pending.review.suggestion, 'Edited intent');
  assert.equal(pending.review.target.initiativeId, initiative.entityId);
  assert.match((await review.recover()).get(candidate.entityId).message, /Changed during review/);
  await review.open();
  assert.equal((await allRecords(review.targets.initiative))[0].status, 'ended');
  assert.deepEqual(await review.targets.action.history(pending.review.target.entityId), []);
  assert.deepEqual(await allRecords(review.targets.action), []);
 } finally { await s.f.close(); }
});


test('an existing attached Action can finish its receipt after the Initiative ends, subject to conflicts', async t => {
 for (const conflicted of [false, true]) {
  await t.test(conflicted ? 'divergent Action revisions keep the receipt pending' : 'one receipt preserves the completed Action', async () => {
   const s = await setup();
   try {
    const {initiative: initiatives, action: actions} = s.review.targets;
    const initiative = (await initiatives.save({title: 'Delivered', goal: '', progress: '', status: 'active', sources: []})).record;
    const candidate = await s.candidate('action');
    s.f.fail((cmd, args) => cmd === 'actionWrite' && JSON.parse(args.text).review?.state === 'done');
    await assert.rejects(s.review.decide(candidate, 'attach', {targetId: initiative.entityId}), /Not saved/);
    const [written] = await allRecords(actions);
    await endInitiative(initiatives, actions, initiative, {[written.entityId]: {kind: 'completed', revision: written.revision}});
    if (conflicted) {
     const competing = actions.prepare({...written, description: 'Peer edit'}, written);
     await s.adapter('actionWrite', {workspaceId: candidate.workspaceId,
      path: `revisions/${written.entityId}/${competing.revision}.json`, text: JSON.stringify(competing)});
    }
    await s.f.removeIndex(); await s.candidates.open(); await s.review.open();
    if (conflicted) assert.match((await s.review.recover()).get(candidate.entityId).message, /target synchronization conflict/);
    else { await s.review.recover(); await s.review.recover(); }
    const [receipt] = await allRecords(s.candidates);
    assert.equal(receipt.review.target.revision, written.revision);
    assert.equal(receipt.review.state, conflicted ? 'pending' : 'done');
    const history = await s.candidates.history(candidate.entityId);
    assert.equal(history.filter(r => r.review?.state === 'done').length, conflicted ? 0 : 1);
    assert.equal((await actions.history(written.entityId)).length, conflicted ? 3 : 2);
    const stored = await allRecords(actions);
    assert.equal(stored.length, 1);
    if (!conflicted) assert.equal(stored[0].status, 'completed');
    assert.equal((await allRecords(initiatives))[0].status, 'ended');
   } finally { await s.f.close(); }
  });
 }
});

test('a different Action stored under the approved revision identity cannot receive its receipt', async () => {
 const s = await setup();
 try {
  const candidate = await s.candidate('action');
  s.f.fail((cmd, args) => cmd === 'actionWrite' && args.path.startsWith('revisions/') && JSON.parse(args.text).entityType === 'action');
  await assert.rejects(s.review.decide(candidate, 'confirm'), /Not saved/);
  const [pending] = await allRecords(s.candidates);
  const different = {...pending.review.target, description: 'Different decision'};
  await s.adapter('actionWrite', {workspaceId: different.workspaceId,
   path: `revisions/${different.entityId}/${different.revision}.json`, text: JSON.stringify(different)});
  await s.review.open();
  assert.match((await s.review.recover()).get(candidate.entityId).message, /Target revision.*conflict/);
  assert.equal((await allRecords(s.candidates))[0].review.state, 'pending');
  assert.equal((await allRecords(s.review.targets.action))[0].description, 'Different decision');
 } finally { await s.f.close(); }
});

test('ending an Initiative while its first reviewed Action write is in flight cannot leave it Ended with unfinished work', async () => {
 const s = await setup();
 try {
  // Track real adapter requests from the closing screen so the interleaving does
  // not depend on how long the storage harness takes to answer.
  let closeRequest;
  const closingAdapter = (...args) => closeRequest = s.adapter(...args);
  const closer = new CandidateReview(closingAdapter, s.candidates); await closer.open();
  const {action: actions, initiative: initiatives} = closer.targets;
  const initiative = (await initiatives.save({title: 'Local race', goal: '', progress: '', status: 'active', sources: []})).record;
  const candidate = await s.candidate('action');
  const writing = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const adapter = async (cmd, args) => {
   if (cmd === 'actionWrite' && args.path.startsWith('revisions/') && JSON.parse(args.text).entityType === 'action') {
    writing.resolve(); await resume.promise;
   }
   return s.adapter(cmd, args);
  };
  const review = new CandidateReview(adapter, s.candidates); await review.open();
  const confirm = review.decide(candidate, 'attach', {targetId: initiative.entityId});
  await writing.promise;
  const close = endInitiative(initiatives, actions, initiative, {});
  const closing = Promise.allSettled([close]);
  let served;
  do {
   served = closeRequest;
   await served;
   await new Promise(resolve => setImmediate(resolve));
  } while (served !== closeRequest);
  resume.resolve();
  await confirm;
  const [result] = await closing;
  assert.equal(result.status, 'rejected');
  assert.match(result.reason.message, /every unfinished action/);
  assert.equal((await allRecords(initiatives))[0].status, 'active');
  assert.equal((await allRecords(actions))[0].initiativeId, initiative.entityId);
 } finally { await s.f.close(); }
});

test('an isolated Candidate repair failure leaves the next decision recoverable', async t => {
 for (const failure of ['current file', 'index row']) {
  for (const mode of ['manual', 'automatic']) await t.test(mode + ', ' + failure, async () => {
   const s = await setup();
   try {
    const pending = [];
    for (const description of ['A', 'B']) {
     const suggested = await s.candidate('action');
     s.f.fail((cmd, args) => cmd === 'actionWrite' && args.path.startsWith('revisions/') && JSON.parse(args.text).entityType === 'action');
     await assert.rejects(s.review.decide(suggested, 'confirm', {description}), /Not saved/);
     pending.push((await s.candidates.query({entityId: suggested.entityId})).actions[0]);
    }
    const [a, b] = pending;
    // A has a durable receipt, but its current Candidate file still shows the pending revision.
    const done = s.candidates.prepare({...a, review: {...a.review, state: 'done'}}, a);
    await s.review.targets.action.save({}, null, a.review.target);
    await s.adapter('actionWrite', {workspaceId: a.workspaceId, path: `revisions/${a.entityId}/${done.revision}.json`, text: JSON.stringify(done)});
    if (failure === 'current file') {
     s.f.fail((cmd, args) => cmd === 'actionWrite' && args.path === `candidates/${a.entityId}.json`, 100);
    } else {
     s.f.fail((cmd, args) => cmd === 'actionIndex' && args.record?.entityId === a.entityId, 100);
    }
    const failures = await s.review.recover(mode === 'manual' ? b : undefined);
    assert.deepEqual([...failures.keys()], mode === 'manual' ? [] : [a.entityId]);
    assert.equal((await s.candidates.query({entityId:b.entityId})).actions[0].review.state, 'done');
    assert.deepEqual(await s.review.targets.action.history(b.review.target.entityId), [b.review.target]);
    assert.deepEqual(await s.review.targets.action.history(a.review.target.entityId), [a.review.target]);
   } finally { await s.f.close(); }
  });
 }
});

async function stageTopicRevision(topics, description) {
 const record = topics.prepare({description, sources: []});
 await topics.request('actionWrite', {
  path: `revisions/${record.entityId}/${record.revision}.json`, text: JSON.stringify(record)});
 return record;
}

test('a Topic Candidate respects the Library name even before the durable Topic reaches the index', async () => {
 const s = await setup();
 try {
  const candidate = await s.candidate('topic');
  const library = new Library(s.adapter); await library.open();
  const atlas = await stageTopicRevision(library.topics, 'Atlas');
  assert.deepEqual(await allRecords(library.topics), []);
  await assert.rejects(s.review.decide(candidate, 'confirm', {description: ' Atlas '}), /同名主题/);
  assert.deepEqual(await s.candidates.history(candidate.entityId), [candidate]);
  await assert.rejects(library.saveTopic(' Atlas '), /同名主题/);
  const saved = await s.review.decide(candidate, 'confirm', {description: 'atlas'});
  await s.review.decide(candidate, 'confirm', {description: 'atlas'});
  const reopened = new Library(s.adapter); await reopened.open();
  assert.equal(saved.review.state, 'done');
  assert.equal(saved.review.target.description, 'atlas');
  assert.deepEqual(await reopened.topics.history(saved.review.target.entityId), [saved.review.target]);
  assert.deepEqual(await reopened.topics.history(atlas.entityId), [atlas]);
  assert.equal(reopened.records.length, 2);
 } finally { await s.f.close(); }
});

test('a competing Topic blocks only the pending first write, while a saved Topic gets its receipt', async () => {
 const s = await setup();
 try {
  const pending = [];
  for (const [name, stage] of [['Atlas', 'target'], ['Harbor', 'receipt'], ['Summit', 'target']]) {
   const candidate = await s.candidate('topic');
   interruptTopicDecision(s.f, stage);
   await assert.rejects(s.review.decide(candidate, 'confirm', {description: name}), /Not saved/);
   pending.push((await s.candidates.query({entityId: candidate.entityId})).actions[0]);
  }
  const [blocked, written, healthy] = pending;
  const topics = s.review.targets.topic;
  const peer = await stageTopicRevision(topics, 'Atlas');
  assert.deepEqual(await allRecords(topics), [written.review.target]);

  const failures = await s.review.recover();
  assert.deepEqual([...failures.keys()], [blocked.entityId]);
  assert.match(failures.get(blocked.entityId).message, /同名主题/);
  await s.candidates.open(); await s.review.open();
  assert.match((await s.review.recover(blocked)).get(blocked.entityId).message, /同名主题/);
  assert.deepEqual((await s.candidates.query({entityId: blocked.entityId})).actions, [blocked]);
  assert.deepEqual(await topics.history(blocked.review.target.entityId), []);
  assert.deepEqual(await topics.history(peer.entityId), [peer]);
  for (const record of [written, healthy]) {
   const [saved] = (await s.candidates.query({entityId: record.entityId})).actions;
   assert.deepEqual(saved.review, {...record.review, state: 'done'});
   assert.deepEqual(await topics.history(record.review.target.entityId), [record.review.target]);
  }
 } finally { await s.f.close(); }
});

test('a Topic name belongs to its Workspace and a matching receipt survives later reuse of the name', async () => {
 const s = await setup(), other = await storageFixture();
 try {
  const separate = new Library(other.adapter); await separate.open();
  const separateAtlas = await separate.saveTopic('Atlas');
  const candidate = await s.candidate('topic');
  assert.notEqual(candidate.workspaceId, separateAtlas.workspaceId);
  interruptTopicDecision(s.f, 'receipt');
  await assert.rejects(s.review.decide(candidate, 'confirm', {description: 'Atlas'}), /Not saved/);
  const [pending] = await allRecords(s.candidates);
  const original = pending.review.target;
  const library = new Library(s.adapter); await library.open();
  const renamed = await library.saveTopic('Orion', original);
  const replacement = await library.saveTopic('Atlas');
  await s.review.open();
  assert.equal((await s.review.recover()).size, 0);
  const [saved] = await allRecords(s.candidates);
  assert.deepEqual(saved.review, {...pending.review, state: 'done'});
  assert.deepEqual(await library.topics.history(replacement.entityId), [replacement]);
  assert.deepEqual((await library.topics.query({entityId: original.entityId})).actions, [renamed]);
  assert.equal((await library.topics.history(original.entityId)).length, 2);
  assert.deepEqual(await separate.topics.history(separateAtlas.entityId), [separateAtlas]);
 } finally { await s.f.close(); await other.close(); }
});

for (const fail of [false, true]) test(`overlapping Library creation waits for a Candidate Topic write to ${fail ? 'fail' : 'commit'}`, async () => {
 const s = await setup();
 const writing = Promise.withResolvers(), resume = Promise.withResolvers();
 try {
  const candidate = await s.candidate('topic');
  const review = new CandidateReview(async (cmd, args) => {
   if (isTopicRevision(cmd, args)) {
    writing.resolve(); await resume.promise;
    if (fail) throw Error('Interrupted Topic write');
   }
   return s.adapter(cmd, args);
  }, s.candidates);
  await review.open();
  let latest;
  const library = new Library((...args) => latest = s.adapter(...args));
  await library.open();
  const confirm = Promise.allSettled([review.decide(candidate, 'confirm', {description: 'Atlas'})]);
  await writing.promise;
  let settled = false;
  const creating = Promise.allSettled([library.saveTopic(' Atlas ')]).finally(() => { settled = true; });
  // Drain any requests the Library can make while the first revision is paused.
  let served;
  do {
   served = latest;
   await served;
   await new Promise(resolve => setImmediate(resolve));
  } while (served !== latest);
  const finishedBeforeRelease = settled;
  resume.resolve();
  const [decision] = await confirm;
  const [creation] = await creating;
  assert.equal(finishedBeforeRelease, false, 'Library must wait for the Candidate write');
  assert.equal(decision.status, fail ? 'rejected' : 'fulfilled');
  assert.equal(creation.status, fail ? 'fulfilled' : 'rejected');
  const reopened = new Library(s.adapter); await reopened.open();
  if (fail) {
   assert.match(decision.reason.message, /Not saved/);
   assert.deepEqual(reopened.records, [creation.value]);
   assert.match((await review.recover()).get(candidate.entityId).message, /同名主题/);
  } else {
   assert.match(creation.reason.message, /同名主题/);
   assert.deepEqual(reopened.records, [decision.value.review.target]);
  }
 } finally { resume.resolve(); await s.f.close(); }
});

function interruptActionWrite(f) {
 f.fail((cmd, args) => cmd === 'actionWrite' && JSON.parse(args.text).entityType === 'action');
}

async function delayEmptyIndex(f) {
 const connection = f.connect(), rebuilding = Promise.withResolvers(), resume = Promise.withResolvers();
 const peer = new CandidateRepository(async (cmd, args) => {
  if (cmd === 'actionIndex' && args.records) { rebuilding.resolve(); await resume.promise; }
  return connection.adapter(cmd, args);
 });
 const opening = peer.open();
 await rebuilding.promise;
 return async () => {
  resume.resolve();
  try { await opening; } finally { await connection.close(); }
 };
}

function actionFromNote(note) {
 const [fragment] = batchesFor([note]);
 return validateResponse(response('action').replace(batch.fragmentId, fragment.fragmentId).replace(text, note.text), fragment)[0];
}

async function interruptedAction(t, {secondSource = false, delayIndex = false} = {}) {
 const f = await storageFixture();
 t.after(() => f.close());
 const adapter = async (cmd, args) => cmd === 'read' ? {text: await readFile(join(f.root, args.path), 'utf8')} : f.adapter(cmd, args);
 await writeFile(join(f.root, 'reference.md'), text);
 const candidates = new CandidateRepository(adapter); await candidates.open();
 const review = new CandidateReview(adapter, candidates); await review.open();
 const finishIndex = delayIndex && await delayEmptyIndex(f);
 const [fields] = validateResponse(response('action'), batch);
 if (secondSource) {
  const other = {path: 'other.md', text: 'Independent supporting evidence'};
  await writeFile(join(f.root, other.path), other.text);
  fields.sources.push(actionFromNote(other).sources[0]);
 }
 const candidate = (await candidates.save({...fields, status: 'suggested'})).record;
 const actions = review.targets.action;
 interruptActionWrite(f);
 await assert.rejects(review.decide(candidate, 'confirm', {description: 'Reviewed next step'}), /Not saved/);
 const [pending] = await allRecords(candidates);
 const approved = pending.review.target;
 assert.equal(pending.review.state, 'pending');
 assert.deepEqual(await actions.history(approved.entityId), []);
 async function loseReceipt() {
  f.fail((cmd, args) => cmd === 'actionWrite' && JSON.parse(args.text).review?.state === 'done');
  assert.match((await review.recover()).get(pending.entityId).message, /Not saved/);
 }
 async function move(from, to) {
  const intent = await captureNoteMove([actions, candidates], from, to, candidates.workspaceId);
  await rename(join(f.root, from), join(f.root, to));
  await moveReferences([actions, candidates], from, to, candidates.workspaceId, intent);
 }
 async function verifyRestoredSource(retry) {
  assert.deepEqual(await actions.history(approved.entityId), []);
  assert.equal((await allRecords(candidates))[0].review.state, 'pending');
  await writeFile(join(f.root, 'moved.md'), text);
  assert.equal((await retry.recover()).size, 0);
  assert.equal((await allRecords(actions))[0].sources[0].path, 'moved.md');
 }
 return {f, adapter, candidates, review, actions, pending, approved, move, loseReceipt, verifyRestoredSource, finishIndex};
}

for (const mode of ['manual', 'automatic']) test(`${mode} recovery opens the moved Note from the saved Action after restart`, async t => {
 const {f, adapter, candidates, review, actions, approved, move} = await interruptedAction(t);
 await move('reference.md', 'moved.md');
 if (mode === 'automatic') await writeFile(join(f.root, 'reference.md'), 'Unrelated replacement');
 const [moved] = await allRecords(candidates);
 assert.equal(moved.sources[0].path, 'moved.md');
 assert.equal((await review.recover(mode === 'manual' ? moved : undefined)).size, 0);
 await f.removeIndex();
 await candidates.open(); await actions.open();
 const [done] = await allRecords(candidates);
 assert.equal(done.review.state, 'done');
 const saved = await allRecords(actions);
 assert.equal(saved.length, 1);
 assert.equal(saved[0].sources[0].path, 'moved.md');
 assert.equal((await adapter('read', saved[0].sources[0])).text, text);
 assert.deepEqual(saved[0], {...approved, sources: [{...approved.sources[0], path: 'moved.md'}]});
 assert.deepEqual(await actions.history(approved.entityId), saved);
});

test('a replacement retaining the approved fragment cannot stand in for the original or moved Note', async t => {
 const {f, candidates, review, actions, pending, approved, move} = await interruptedAction(t);
 for (const path of ['reference.md', 'moved.md']) {
  if (path === 'moved.md') {
   await move('reference.md', path);
  }
  await writeFile(join(f.root, path), text + ' Different Note.');
  const failure = (await review.recover()).get(pending.entityId);
  assert.equal(failure?.path, path);
  assert.match(failure.message, /Source changed/);
  assert.deepEqual(await actions.history(approved.entityId), []);
  assert.equal((await allRecords(candidates))[0].review.state, 'pending');
  await writeFile(join(f.root, path), text);
 }
 assert.equal((await review.recover()).size, 0);
 assert.equal((await allRecords(actions))[0].sources[0].path, 'moved.md');
});

test('unavailable evidence and matching copies without a verified move keep the decision pending', async t => {
 const {f, candidates, review, actions, pending, approved} = await interruptedAction(t);
 await rename(join(f.root, 'reference.md'), join(f.root, 'one.md'));
 await writeFile(join(f.root, 'two.md'), text);
 const unavailable = (await review.recover()).get(pending.entityId);
 assert.equal(unavailable.path, 'reference.md');
 assert.match(unavailable.message, /Source unavailable/);
 // A synchronized change to the card alone does not establish which copy was approved.
 const changed = (await candidates.save({...pending, sources: [{...pending.sources[0], path: 'two.md'}]}, pending)).record;
 const failure = (await review.recover(changed)).get(pending.entityId);
 assert.equal(failure?.path, 'two.md');
 assert.match(failure.message, /verify/);
 assert.deepEqual(await actions.history(approved.entityId), []);
 assert.equal((await allRecords(candidates))[0].review.state, 'pending');
});

for (const mode of ['manual', 'automatic']) for (const movedCopy of [false, true]) {
 test(`${mode} replay requires a verified move even when both Candidate paths agree (move copy: ${movedCopy})`, async t => {
  const {f, candidates, review, actions, approved, move} = await interruptedAction(t);
  await writeFile(join(f.root, 'copy.md'), text);
  const [current] = await allRecords(candidates);
  const atCopy = source => ({...source, path: 'copy.md'});
  await candidates.save({...current, sources: current.sources.map(atCopy),
   review: {...current.review, sourceFingerprints: current.review.sourceFingerprints.map(atCopy)}}, current);
  if (movedCopy) await move('copy.md', 'other.md');
  await f.removeIndex();
  await candidates.open();
  await review.open();
  const [reopened] = await allRecords(candidates);
  const failure = (await review.recover(mode === 'manual' ? reopened : undefined)).get(current.entityId);
  assert.equal(failure?.path, movedCopy ? 'other.md' : 'copy.md');
  assert.match(failure.message, /verify/);
  assert.deepEqual(await actions.history(approved.entityId), []);
  const [blocked] = await allRecords(candidates);
  assert.equal(blocked.review.state, 'pending');
  assert.deepEqual(blocked.review.target, approved);
 });
}

test('a lost receipt survives another move and later edits without changing either approved source revision', async t => {
 const {f, candidates, review, actions, pending, approved, move, loseReceipt} = await interruptedAction(t, {secondSource: true});
 await move('reference.md', 'first.md');
 await loseReceipt();
 const [written] = await allRecords(actions);
 assert.deepEqual(written, {...approved, sources: [{...approved.sources[0], path: 'first.md'}, approved.sources[1]]});
 assert.deepEqual((await allRecords(candidates))[0].review.target, written);
 await move('first.md', 'second.md');
 const [repaired] = await allRecords(actions);
 const edited = (await actions.save({...repaired, description: 'Later edit', status: 'completed'}, repaired)).record;
 await f.removeIndex();
 await candidates.open(); await review.open();
 assert.equal((await review.recover()).size, 0);
 assert.equal((await review.recover()).size, 0);
 const [done] = await allRecords(candidates);
 assert.equal(done.review.state, 'done');
 assert.deepEqual(done.review.target, written);
 assert.deepEqual(await allRecords(actions), [edited]);
 assert.deepEqual(edited.sources, [{...approved.sources[0], path: 'second.md'}, approved.sources[1]]);
 assert.equal(await readFile(join(f.root, edited.sources[0].path), 'utf8'), text);
 assert.equal(await readFile(join(f.root, edited.sources[1].path), 'utf8'), 'Independent supporting evidence');
 const history = await actions.history(approved.entityId);
 assert.equal(history.length, 3);
 assert.deepEqual(history.find(r => r.revision === approved.revision), written);
 assert.deepEqual((await candidates.history(pending.entityId)).find(r => r.revision === pending.revision), pending);
});

test('a Note replaced while recording a repaired pending target blocks its first Action write', async t => {
 const {f, adapter, pending, move, verifyRestoredSource} = await interruptedAction(t);
 await move('reference.md', 'moved.md');
 const delayed = async (cmd, args) => {
  const result = await adapter(cmd, args);
  if (cmd === 'actionIndex' && args.record?.review?.state === 'pending' && args.record.review.target.sources[0].path === 'moved.md') {
   await writeFile(join(f.root, 'moved.md'), text + ' Replacement.');
  }
  return result;
 };
 const reopened = new CandidateRepository(delayed); await reopened.open();
 const retry = new CandidateReview(delayed, reopened); await retry.open();
 assert.equal((await retry.recover()).get(pending.entityId)?.path, 'moved.md');
 await verifyRestoredSource(retry);
});

test('link repair completed during an evidence read prevents a stale first Action write', async t => {
 const {adapter, candidates, actions, move, approved} = await interruptedAction(t);
 const read = Promise.withResolvers(), resume = Promise.withResolvers();
 const replay = new CandidateReview(async (cmd, args) => {
  const result = await adapter(cmd, args);
  if (cmd === 'read' && args.path === 'reference.md') { read.resolve(); await resume.promise; }
  return result;
 }, candidates);
 await replay.open();
 const recovering = replay.recover();
 await read.promise;
 try { await move('reference.md', 'moved.md'); }
 finally { resume.resolve(); }
 await recovering;
 assert.deepEqual(await actions.history(approved.entityId), []);
 assert.equal((await replay.recover()).size, 0);
 await actions.open();
 assert.equal((await allRecords(candidates))[0].review.state, 'done');
 const [saved] = await allRecords(actions);
 assert.equal(saved.sources[0].path, 'moved.md');
 assert.equal((await adapter('read', saved.sources[0])).text, text);
});

test('a transiently unreadable Action revision cannot change the pending receipt after a move', async t => {
 const {f, adapter, candidates, actions, review, pending, approved, move, loseReceipt} = await interruptedAction(t);
 await loseReceipt();
 await move('reference.md', 'moved.md');
 const [repaired] = await allRecords(actions);
 const path = `revisions/${approved.entityId}/${approved.revision}.json`;
 const temporaryFailure = new CandidateReview(async (cmd, args) => {
  const result = await adapter(cmd, args);
  if (cmd === 'actionFiles' && args.entityType === 'action' && !args.known) {
   delete result.files[path];
   result.warnings.push({path, message: 'Temporary read failure'});
  }
  return result;
 }, candidates);
 await temporaryFailure.open();
 assert.ok((await temporaryFailure.recover()).has(pending.entityId));
 assert.deepEqual((await allRecords(candidates))[0].review.target, approved);
 assert.equal((await review.recover()).size, 0);
 assert.equal((await allRecords(candidates))[0].review.state, 'done');
 assert.deepEqual(await allRecords(actions), [repaired]);
 assert.equal(repaired.sources[0].path, 'moved.md');
 assert.equal((await actions.history(approved.entityId)).length, 2);
});

test('retry rechecks a repaired Note replaced while the first write waits', async t => {
 const {f, adapter, candidates, review, pending, move, verifyRestoredSource} = await interruptedAction(t);
 await move('reference.md', 'moved.md');
 interruptActionWrite(f);
 assert.match((await review.recover()).get(pending.entityId).message, /Not saved/);
 const delayed = new CandidateReview(async (cmd, args) => {
  const result = await adapter(cmd, args);
  if (cmd === 'read') await writeFile(join(f.root, args.path), text + ' Replacement.');
  return result;
 }, candidates);
 await delayed.open();
 assert.equal((await delayed.recover()).get(pending.entityId)?.path, 'moved.md');
 await verifyRestoredSource(review);
});

for (const {interrupted, edited, identical, changedQuote} of [
 {interrupted: 'target'}, {interrupted: 'receipt'},
 {interrupted: 'receipt with a later edit', edited: true},
 {interrupted: 'receipt with identical replacement', edited: true, identical: true},
 {interrupted: 'receipt with a changed quote', edited: true, changedQuote: true}
]) test(`retrying link repair leaves a later confirmation at a reused path intact after a lost ${interrupted}`, async t => {
 const {f, candidates, actions, review, approved} = await interruptedAction(t);
 const intent = await captureNoteMove([actions, candidates], 'reference.md', 'moved.md', candidates.workspaceId);
 await rename(join(f.root, 'reference.md'), join(f.root, 'moved.md'));
 // Link repair was interrupted. A different Note now occupies the same path.
 const other = {path: 'reference.md', text: identical ? text : 'Review a different next step.'};
 await writeFile(join(f.root, other.path), other.text);
 const fields = actionFromNote(other);
 const replacement = (await candidates.save({...fields, status: 'suggested'})).record;
 if (interrupted === 'target') interruptActionWrite(f);
 else f.fail((cmd, args) => cmd === 'actionWrite' && JSON.parse(args.text).review?.state === 'done');
 await assert.rejects(review.decide(replacement, 'confirm'), /Not saved/);
 if (edited) {
  const [written] = await allRecords(actions);
  const sources = written.sources.map(({path, quote, fingerprint}) => ({path, quote, fingerprint}));
  if (changedQuote) {
   other.text = 'A revised replacement Note.';
   await writeFile(join(f.root, other.path), other.text);
   sources[0] = {path: other.path, quote: other.text, fingerprint: fingerprint(other.text)};
  }
  await actions.save({...written, sources, description: 'Later edit'}, written);
 }
 await moveReferences([actions, candidates], other.path, 'moved.md', candidates.workspaceId, JSON.parse(JSON.stringify(intent)));
 assert.equal((await review.recover()).size, 0);
 await f.removeIndex(); await candidates.open(); await actions.open();
 assert.ok((await allRecords(candidates)).every(card => card.review.state === 'done'));
 const saved = await allRecords(actions);
 assert.equal(saved.length, 2);
 for (const action of saved) {
  const original = action.entityId === approved.entityId;
  assert.equal((await actions.history(action.entityId)).length, !original && edited ? 2 : 1);
  if (!original && edited) assert.equal(action.description, 'Later edit');
  assert.equal(action.sources[0].path, original ? 'moved.md' : other.path);
  assert.equal(await readFile(join(f.root, action.sources[0].path), 'utf8'), original ? text : other.text);
 }
});

test('a missing ancestor of a moved Action cannot be recreated with a different source', async t => {
 const {f, candidates, actions, review, pending, approved, move, loseReceipt} = await interruptedAction(t);
 await loseReceipt();
 await move('reference.md', 'moved.md');
 const [repaired] = await allRecords(actions);
 const edited = (await actions.save({...repaired, description: 'Later edit'}, repaired)).record;
 const ancestor = join(f.root, 'LocalNotesData', 'revisions', approved.entityId, approved.revision + '.json');
 await rename(ancestor, ancestor + '.missing');
 assert.match((await review.recover()).get(pending.entityId).message, /conflict/);
 await assert.rejects(readFile(ancestor), {code: 'ENOENT'});
 assert.deepEqual((await allRecords(candidates))[0].review.target, approved);
 await rename(ancestor + '.missing', ancestor);
 assert.equal((await review.recover()).size, 0);
 assert.deepEqual(await allRecords(actions), [edited]);
 assert.equal((await allRecords(candidates))[0].review.state, 'done');
});

test('a pending target committed after capture follows the move, while an added source on that Action stays put', async t => {
 const {f, actions, candidates, review, approved, loseReceipt} = await interruptedAction(t);
 const intent = await captureNoteMove([actions, candidates], 'reference.md', 'moved.md', candidates.workspaceId);
 await loseReceipt();
 await rename(join(f.root, 'reference.md'), join(f.root, 'moved.md'));
 const replacement = 'Unrelated current Note';
 await writeFile(join(f.root, 'reference.md'), replacement);
 const extra = {path: 'reference.md', quote: replacement, fingerprint: fingerprint(replacement)};
 const [written] = await allRecords(actions);
 await actions.save({...written, sources: [extra, ...written.sources]}, written);
 await assert.rejects(moveReferences([actions, candidates], intent.from, intent.to, crypto.randomUUID(), intent), /Workspace/);
 for (let i = 0; i < 2; i++) {
  await moveReferences([actions, candidates], intent.from, intent.to, intent.workspaceId, JSON.parse(JSON.stringify(intent)));
  assert.equal((await review.recover()).size, 0);
 }
 await f.removeIndex(); await actions.open();
 const [saved] = await allRecords(actions);
 assert.deepEqual(saved.sources, [extra, {...approved.sources[0], path: 'moved.md'}]);
 assert.equal((await actions.history(approved.entityId)).length, 3);
});

for (const mode of ['manual', 'automatic']) for (const stage of ['capture', 'repair']) {
 test(`${mode} recovery follows a moved Note after a delayed index rebuild before ${stage}`, async t => {
  const {f, adapter, actions, candidates, pending, approved, finishIndex} = await interruptedAction(t, {delayIndex: true});
  const overwriteIndex = async () => {
   await finishIndex();
   assert.deepEqual(await allRecords(candidates), []);
   assert.equal((await candidates.history(pending.entityId)).length, 2);
  };
  if (stage === 'capture') await overwriteIndex();
  const intent = await captureNoteMove([actions, candidates], 'reference.md', 'moved.md', candidates.workspaceId);
  await rename(join(f.root, intent.from), join(f.root, intent.to));
  if (stage === 'repair') await overwriteIndex();
  await moveReferences([actions, candidates], intent.from, intent.to, intent.workspaceId, intent);
  await writeFile(join(f.root, intent.from), 'Unrelated replacement');
  const reopened = new CandidateRepository(adapter); await reopened.open();
  const replay = new CandidateReview(adapter, reopened); await replay.open();
  const [card] = await allRecords(reopened);
  assert.equal(card.sources[0].path, 'moved.md');
  assert.equal((await replay.recover(mode === 'manual' ? card : undefined)).size, 0);
  assert.equal((await allRecords(reopened))[0].review.state, 'done');
  const saved = await allRecords(replay.targets.action);
  assert.deepEqual(saved, [{...approved, sources: [{...approved.sources[0], path: 'moved.md'}]}]);
  assert.equal((await adapter('read', saved[0].sources[0])).text, text);
 });
}

test('a repeated repair leaves matching links added at the reused path on already repaired records', async t => {
 const {f, actions, candidates, review, loseReceipt} = await interruptedAction(t);
 await loseReceipt();
 const [written] = await allRecords(actions);
 const initiatives = review.targets.initiative;
 const repositories = [actions, initiatives, candidates];
 const intent = await captureNoteMove(repositories, 'reference.md', 'moved.md', candidates.workspaceId);
 await rename(join(f.root, intent.from), join(f.root, intent.to));
 await writeFile(join(f.root, intent.from), text);
 await moveReferences(repositories, intent.from, intent.to, intent.workspaceId, intent);
 const [repaired] = await allRecords(actions);
 const edited = (await actions.save({...repaired, sources: [...repaired.sources, ...written.sources]}, repaired)).record;
 const added = (await initiatives.save({title: 'Added after the move', goal: '', progress: '', status: 'active', sources: written.sources})).record;
 await moveReferences(repositories, intent.from, intent.to, intent.workspaceId, JSON.parse(JSON.stringify(intent)));
 assert.deepEqual(await allRecords(actions), [edited]);
 assert.deepEqual(await allRecords(initiatives), [added]);
});

for (const missing of [false, true]) test(`identical replacement cannot satisfy an older decision after reload with ${missing ? 'unavailable capture' : 'outstanding repair'}`, async t => {
 const {f, adapter, candidates, actions, pending, approved} = await interruptedAction(t);
 if (missing) f.fail((cmd, args) => cmd === 'actionFiles' && args.entityType === 'candidate');
 const intent = await captureNoteMove([actions, candidates], 'reference.md', 'moved.md', candidates.workspaceId);
 assert.deepEqual(intent.unavailable, missing ? ['candidate'] : []);
 await rename(join(f.root, intent.from), join(f.root, intent.to));
 await writeFile(join(f.root, intent.from), text);
 assert.equal(intent.guardAfterRepair, missing);
 const moveToken = (workspace, path) => workspace === intent.workspaceId && path === intent.from ? intent.token : null;
 const reopened = new CandidateRepository(adapter, {now: () => pending.modifiedAt});
 await reopened.open();
 const replay = new CandidateReview(adapter, reopened, moveToken); await replay.open();
 assert.match((await replay.recover()).get(pending.entityId)?.message || '', /moved/);
 assert.deepEqual(await actions.history(approved.entityId), []);
 if (!missing) {
  await moveReferences([actions, reopened], intent.from, intent.to, intent.workspaceId, intent);
  assert.equal((await replay.recover()).size, 0);
  assert.equal((await allRecords(actions))[0].sources[0].path, intent.to);
  return;
 }
 // Neither a clock-skewed later edit nor a same-tick fresh decision proves identity.
 const skewed = new CandidateRepository(adapter, {now: () => '2099-01-01T00:00:00.000Z'}); await skewed.open();
 const edited = (await skewed.save({...pending, description: 'Edited after move'}, pending)).record;
 const [fields] = validateResponse(response('action'), batch);
 const fresh = (await reopened.save({...fields, status: 'suggested'})).record;
 interruptActionWrite(f);
 await assert.rejects(replay.decide(fresh, 'confirm'), /Not saved/);
 const [healthy] = validateResponse(response('action'), batch);
 await writeFile(join(f.root, 'other.md'), text);
 healthy.sources[0].path = 'other.md';
 const unrelated = (await reopened.save({...healthy, status: 'suggested'})).record;
 interruptActionWrite(f);
 await assert.rejects(replay.decide(unrelated, 'confirm'), /Not saved/);
 await f.removeIndex(); await reopened.open();
 const restarted = new CandidateReview(adapter, reopened, moveToken); await restarted.open();
 assert.deepEqual([...(await restarted.recover()).keys()], [edited.entityId]);
 assert.deepEqual(await actions.history(approved.entityId), []);
 assert.deepEqual((await allRecords(actions)).map(a => a.sources[0].path).sort(), ['other.md', intent.from]);
 assert.equal((await allRecords(reopened)).find(card => card.entityId === fresh.entityId).modifiedAt, pending.modifiedAt);
});

for (const receipt of ['pending', 'reconciled', 'done']) test(`moving a guarded replacement preserves an older written Action (receipt ${receipt})`, async t => {
 const {f, adapter, candidates, review, actions, approved, loseReceipt} = await interruptedAction(t);
 if (receipt === 'done') assert.equal((await review.recover()).size, 0);
 else await loseReceipt();
 await rename(join(f.root, 'reference.md'), join(f.root, 'original.md'));
 await writeFile(join(f.root, 'reference.md'), text);
 const guard = (_, path) => path === 'reference.md' ? 'legacy-move' : null;
 const replay = new CandidateReview(adapter, candidates, guard); await replay.open();
 if (receipt === 'reconciled') assert.equal((await replay.recover()).size, 0);
 const added = {path: 'reference.md', quote: 'real next step', fingerprint: fingerprint(text)};
 const sources = receipt === 'done' ? [...approved.sources, added] : approved.sources;
 const edited = (await actions.save({...approved, description: 'Later edit', sources}, approved)).record;
 const fresh = (await candidates.save({...validateResponse(response('action'), batch)[0], status: 'suggested'})).record;
 const confirmed = await replay.decide(fresh, 'confirm');
 const intent = await captureNoteMove([actions, candidates], 'reference.md', 'replacement.md', candidates.workspaceId, guard);
 await rename(join(f.root, intent.from), join(f.root, intent.to));
 await moveReferences([actions, candidates], intent.from, intent.to, intent.workspaceId, JSON.parse(JSON.stringify(intent)));
 await f.removeIndex(); await candidates.open(); await replay.open();
 assert.equal((await replay.recover()).size, 0);
 const records = await allRecords(actions);
 const original = records.find(r => r.entityId === approved.entityId);
 if (receipt === 'done') {
  assert.deepEqual(original.sources, [...approved.sources, {...added, path: intent.to}]);
  assert.equal(original.description, edited.description);
 } else assert.deepEqual(original, edited);
 assert.equal((await actions.history(approved.entityId)).length, receipt === 'done' ? 3 : 2);
 assert.equal(records.find(r => r.entityId === confirmed.review.target.entityId).sources[0].path, intent.to);
 const cards = await allRecords(candidates);
 assert.equal(cards.find(r => r.entityId !== fresh.entityId).sources[0].path, intent.from);
 assert.equal(cards.find(r => r.entityId === fresh.entityId).sources[0].path, intent.to);
});

for (const priorMove of [false, true]) for (const store of ['healthy', 'unavailable', 'partial']) {
 test(`guarded replacement preserves the original (prior move: ${priorMove}, store: ${store})`, async t => {
  const {f, adapter, candidates, review, actions, approved, move} = await interruptedAction(t);
  assert.equal((await review.recover()).size, 0);
  if (priorMove) await move('reference.md', 'second.md');
  const from = priorMove ? 'second.md' : 'reference.md';
  const [original] = await allRecords(actions);
  await rename(join(f.root, from), join(f.root, 'unverified.md'));
  await writeFile(join(f.root, from), text);
  const guard = (_, path) => path === from ? 'legacy-move' : null;
  const replay = new CandidateReview(adapter, candidates, guard); await replay.open();
  const fields = actionFromNote({path: from, text});
  const fresh = (await candidates.save({...fields, status: 'suggested'})).record;
  const confirmed = await replay.decide(fresh, 'confirm');
  const unavailable = store === 'unavailable';
  if (unavailable) f.fail((cmd, args) => cmd === 'actionFiles' && args.entityType === 'candidate');
  let capture = candidates;
  if (store === 'partial') {
   const card = (await allRecords(candidates)).find(r => r.entityId !== fresh.entityId);
   const warning = withReadWarning(adapter, card);
   warning.inject();
   capture = new CandidateRepository(warning.adapter);
  }
  const intent = await captureNoteMove([actions, capture], from, 'replacement.md', candidates.workspaceId, guard);
  await rename(join(f.root, from), join(f.root, intent.to));
  await moveReferences(unavailable ? [actions] : [actions, candidates], from, intent.to, intent.workspaceId, intent);
  await f.removeIndex(); await candidates.open(); await actions.open();
  const records = await allRecords(actions);
  assert.deepEqual(records.find(r => r.entityId === approved.entityId), original);
  assert.equal((await actions.history(approved.entityId)).length, priorMove ? 2 : 1);
  const card = (await allRecords(candidates)).find(r => r.entityId !== fresh.entityId);
  assert.equal(card.sources[0].path, from);
  assert.deepEqual(card.review.target, approved);
  assert.equal(records.find(r => r.entityId === confirmed.review.target.entityId).sources[0].path, unavailable ? from : intent.to);
 });
}

for (const guarded of [false, true]) test(`a resolved Action merge does not prove a source edit (guarded: ${guarded})`, async t => {
 const {f, adapter, candidates, review, actions, approved} = await interruptedAction(t);
 assert.equal((await review.recover()).size, 0);
 const local = (await actions.save({...approved, description: 'Local edit'}, approved)).record;
 const peer = actions.prepare({...approved, status: 'completed'}, approved);
 await adapter('actionWrite', {workspaceId: peer.workspaceId, path: `revisions/${peer.entityId}/${peer.revision}.json`, text: JSON.stringify(peer)});
 await actions.open();
 const merged = (await actions.resolve(approved.entityId, {...local, status: 'completed'})).record;
 assert.equal(merged.parents.length, 2);
 if (guarded) {
  await rename(join(f.root, 'reference.md'), join(f.root, 'unverified.md'));
  await writeFile(join(f.root, 'reference.md'), text);
 }
 const guard = (_, path) => guarded && path === 'reference.md' ? 'legacy-move' : null;
 const intent = await captureNoteMove([actions, candidates], 'reference.md', 'moved.md', candidates.workspaceId, guard);
 await rename(join(f.root, intent.from), join(f.root, intent.to));
 await moveReferences([actions, candidates], intent.from, intent.to, intent.workspaceId, intent);
 await f.removeIndex(); await actions.open(); await candidates.open();
 const [saved] = await allRecords(actions);
 assert.equal(saved.sources[0].path, guarded ? intent.from : intent.to);
 assert.equal((await allRecords(candidates))[0].sources[0].path, saved.sources[0].path);
 assert.equal((await actions.history(approved.entityId)).length, guarded ? 4 : 5);
 if (guarded) assert.deepEqual(saved, merged);
});

test('an outstanding move never blocks receipt-only recovery', async t => {
 const {adapter, candidates, actions, approved, loseReceipt} = await interruptedAction(t);
 await loseReceipt();
 const replay = new CandidateReview(adapter, candidates, () => 'unverified-move'); await replay.open();
 assert.equal((await replay.recover()).size, 0);
 assert.deepEqual(await actions.history(approved.entityId), [approved]);
});

for (const interrupted of [true, false]) test(`a suggested card freshly confirmed against an identical replacement stays at that path after ${interrupted ? 'interruption' : 'completion'}`, async t => {
 const {f, adapter, candidates, actions, pending} = await interruptedAction(t);
 const suggestion = (await candidates.save({...validateResponse(response('action'), batch)[0], status: 'suggested'})).record;
 const intent = await captureNoteMove([actions, candidates], 'reference.md', 'moved.md', candidates.workspaceId);
 await rename(join(f.root, intent.from), join(f.root, intent.to));
 await writeFile(join(f.root, intent.from), text);
 const replay = new CandidateReview(adapter, candidates, (_, path) => path === intent.from ? intent.token : null);
 await replay.open();
 if (interrupted) {
  const destination = (await replay.targets.initiative.save({title: 'Destination', status: 'active', goal: '', progress: ''})).record;
  interruptActionWrite(f);
  await assert.rejects(replay.decide(suggestion, 'attach', {targetId: destination.entityId, description: 'Approved after move'}), /Not saved/);
 } else await replay.decide(suggestion, 'confirm');
 await moveReferences([actions, candidates], intent.from, intent.to, intent.workspaceId, intent);
 await candidates.open();
 assert.equal((await replay.recover()).size, 0);
 await f.removeIndex(); await candidates.open(); await actions.open();
 for (const card of await allRecords(candidates)) {
  const path = card.entityId === pending.entityId ? intent.to : intent.from;
  assert.equal(card.sources[0].path, path);
  assert.equal(card.review.state, 'done');
  const history = await actions.history(card.review.target.entityId);
  assert.equal(history.length, 1);
  assert.equal(history[0].sources[0].path, path);
 }
});

for (const timing of ['before', 'queued across', 'after']) test(`a suggestion confirmed ${timing} the physical move keeps its reviewed Note`, async t => {
 const {f, adapter, candidates, actions, pending} = await interruptedAction(t);
 const suggestion = (await candidates.save({...validateResponse(response('action'), batch)[0], status: 'suggested'})).record;
 const intent = await captureNoteMove([actions, candidates], 'reference.md', 'moved.md', candidates.workspaceId);
 let moved = false;
 const replay = new CandidateReview(adapter, candidates, (_, path) => moved && path === intent.from ? intent.token : null);
 await replay.open();
 const decide = () => replay.decide(suggestion, 'confirm');
 const gate = Promise.withResolvers();
 let queued;
 if (timing === 'queued across') {
  replay.serialize(() => gate.promise);
  queued = decide();
 } else f.fail((cmd, args) => cmd === 'actionWrite' && JSON.parse(args.text).review?.state === 'done');
 if (timing === 'before') await assert.rejects(decide(), /Not saved/);
 await rename(join(f.root, intent.from), join(f.root, intent.to));
 moved = true;
 await writeFile(join(f.root, intent.from), text);
 if (timing === 'after') await assert.rejects(decide(), /Not saved/);
 if (queued) {
  gate.resolve();
  await assert.rejects(queued, /moved/);
  assert.deepEqual(await allRecords(actions), []);
 }
 await moveReferences([actions, candidates], intent.from, intent.to, intent.workspaceId, JSON.parse(JSON.stringify(intent)));
 await f.removeIndex(); await candidates.open(); await actions.open();
 assert.equal((await replay.recover()).size, 0);
 assert.equal((await replay.recover()).size, 0);
 const card = (await allRecords(candidates)).find(card => card.entityId !== pending.entityId);
 const path = timing === 'after' ? intent.from : intent.to;
 assert.equal(card.sources[0].path, path);
 if (queued) return assert.equal(card.review, undefined);
 assert.equal(card.review.state, 'done');
 const action = (await allRecords(actions)).find(action => action.entityId === card.review.target.entityId);
 assert.equal(action.sources[0].path, path);
 assert.equal((await actions.history(action.entityId)).length, timing === 'after' ? 1 : 2);
});

test('a second fragment sharing the same quote and Note fingerprint is not the captured link', async t => {
 const {f, candidates, actions, loseReceipt} = await interruptedAction(t);
 await loseReceipt();
 const [written] = await allRecords(actions);
 const intent = await captureNoteMove([actions, candidates], 'reference.md', 'moved.md', candidates.workspaceId);
 await rename(join(f.root, intent.from), join(f.root, intent.to));
 await writeFile(join(f.root, intent.from), text);
 const extra = {...written.sources[0], fragmentId: 'other-fragment'};
 await actions.save({...written, sources: [extra, ...written.sources]}, written);
 await moveReferences([actions, candidates], intent.from, intent.to, intent.workspaceId, intent);
 const [saved] = await allRecords(actions);
 assert.deepEqual(saved.sources, [extra, {...written.sources[0], path: intent.to}]);
});

function withReadWarning(adapter, affected) {
 const path = `revisions/${affected.entityId}/${affected.revision}.json`;
 let fail = false;
 const read = async (cmd, args) => {
  const result = await adapter(cmd, args);
  if (fail && cmd === 'actionFiles' && args.entityType === affected.entityType) {
   fail = false;
   delete result.files[path];
   delete result.stamps[path];
   result.warnings.push({path, message: 'Temporary read failure'});
  }
  return result;
 };
 return {adapter: read, path, inject() { fail = true; }, verify() { assert.equal(fail, false); }};
}

function withActionReadWarning(adapter, candidates, affected) {
 const warning = withReadWarning(adapter, affected);
 return {...warning, replay: new CandidateReview(warning.adapter, candidates)};
}

for (const related of [true, false]) test(`a temporary read warning for ${related ? 'a captured' : 'an unrelated'} Action during repair is scoped to the affected record`, async t => {
 const {f, adapter, candidates, actions, approved, loseReceipt} = await interruptedAction(t);
 await loseReceipt();
 const other = (await actions.save({description: 'Unrelated Action'})).record;
 const intent = await captureNoteMove([actions, candidates], 'reference.md', 'moved.md', candidates.workspaceId);
 await rename(join(f.root, intent.from), join(f.root, intent.to));
 await writeFile(join(f.root, intent.from), text);
 const affected = related ? approved : other;
 const {replay, inject, verify} = withActionReadWarning(adapter, candidates, affected);
 await replay.open();
 inject();
 const repair = () => moveReferences([replay.targets.action, candidates], intent.from, intent.to, intent.workspaceId, JSON.parse(JSON.stringify(intent)));
 if (related) {
  await assert.rejects(repair(), /history|conflict/);
  assert.equal((await allRecords(candidates))[0].sources[0].path, intent.from);
  await candidates.open(); await replay.open();
 }
 await repair();
 verify();
 await repair();
 await f.removeIndex(); await candidates.open(); await replay.open();
 assert.equal((await replay.recover()).size, 0);
 assert.equal((await allRecords(candidates))[0].review.state, 'done');
 assert.equal((await allRecords(actions)).find(row => row.entityId === approved.entityId).sources[0].path, intent.to);
 assert.equal((await actions.history(approved.entityId)).length, 2);
 assert.deepEqual(await actions.history(other.entityId), [other]);
});

test('a confirmation queued on a suggestion saved after capture cannot outlive repair cleanup', async t => {
 const {f, adapter, candidates, actions} = await interruptedAction(t);
 const intent = await captureNoteMove([actions, candidates], 'reference.md', 'moved.md', candidates.workspaceId);
 const late = (await candidates.save({...validateResponse(response('action'), batch)[0], status: 'suggested'})).record;
 let guard = false;
 const replay = new CandidateReview(adapter, candidates, (_, path) => guard && path === intent.from ? intent.token : null);
 await replay.open();
 const gate = Promise.withResolvers();
 replay.serialize(() => gate.promise);
 const stale = replay.decide(late, 'confirm');
 await rename(join(f.root, intent.from), join(f.root, intent.to));
 await writeFile(join(f.root, intent.from), text);
 guard = await moveReferences([actions, candidates], intent.from, intent.to, intent.workspaceId, intent);
 gate.resolve();
 await assert.rejects(stale, /moved/);
 assert.deepEqual(await allRecords(actions), []);
 await candidates.open(); await replay.open();
 await replay.decide(late, 'confirm');
 const [saved] = await allRecords(actions);
 assert.equal(saved.sources[0].path, intent.from);
 assert.deepEqual(await actions.history(saved.entityId), [saved]);
});

for (const moves of [0, 1, 3]) for (const mode of ['original', 'edited', 'relinked', 'detour', 'unrelated', 'missing']) test(`a completed confirmation survives a capture warning (Action ${mode}, ${moves} prior moves)`, async t => {
 const {f, adapter, candidates, review, actions, approved, move} = await interruptedAction(t);
 assert.equal((await review.recover()).size, 0);
 let from = 'reference.md';
 for (let n = 1; n <= moves; n++) {
  const next = `previous-${n}.md`;
  await move(from, next);
  from = next;
  await f.removeIndex(); await actions.open(); await candidates.open();
 }
 let [latest] = await allRecords(actions);
 if (mode === 'edited') latest = (await actions.save({...latest, description: 'Later edit'}, latest)).record;
 const changedLink = mode === 'relinked' || mode === 'detour';
 if (changedLink) {
  const sources = mode === 'detour' ? [{...latest.sources[0], path: 'different.md'}] : [];
  const replaced = (await actions.save({...latest, sources}, latest)).record;
  latest = (await actions.save({...replaced, sources: latest.sources}, replaced)).record;
 }
 const other = (await actions.save({description: 'Unrelated'})).record;
 const affected = mode === 'unrelated' ? other : latest;
 const {replay: temporary, path, inject, verify} = withActionReadWarning(adapter, candidates, affected);
 inject();
 const intent = await captureNoteMove([temporary.targets.action, candidates], from, 'moved.md', candidates.workspaceId);
 verify();
 const history = await actions.history(approved.entityId);
 if (mode === 'missing') {
  for (const file of [`revisions/${approved.entityId}`, `actions/${approved.entityId}.json`]) {
   await rename(join(f.root, 'LocalNotesData', file), join(f.root, file.split('/').at(-1)));
  }
 }
 await rename(join(f.root, intent.from), join(f.root, intent.to));
 await writeFile(join(f.root, intent.from), text);
 for (let i = 0; i < 2; i++) await moveReferences([actions, candidates], intent.from, intent.to, intent.workspaceId, JSON.parse(JSON.stringify(intent)));
 await f.removeIndex(); await actions.open(); await candidates.open();
 const [card] = await allRecords(candidates);
 assert.equal(card.review.state, 'done');
 assert.equal(card.sources[0].path, intent.to);
 assert.deepEqual(await actions.history(other.entityId), [other]);
 const saved = (await allRecords(actions)).find(row => row.entityId === approved.entityId);
 if (mode === 'missing') {
  assert.equal(saved, undefined);
  assert.deepEqual(await actions.history(approved.entityId), []);
  return;
 }
 assert.equal(saved.sources[0].path, changedLink ? intent.from : intent.to);
 assert.equal(saved.description, latest.description);
 assert.equal((await actions.history(approved.entityId)).length, history.length + (changedLink ? 0 : 1));
});

for (const captured of [true, false]) test(`the last evidence read cannot miss an acknowledged move (capture ${captured})`, async t => {
 const {f, adapter, candidates, actions, approved, pending} = await interruptedAction(t, {secondSource: true});
 if (!captured) f.fail((cmd, args) => cmd === 'actionFiles' && args.entityType === 'candidate');
 const intent = await captureNoteMove([actions, candidates], 'reference.md', 'moved.md', candidates.workspaceId);
 let reads = 0, published = false;
 const replay = new CandidateReview(async (cmd, args) => {
  const result = await adapter(cmd, args);
  if (cmd === 'read' && args.path === 'other.md' && ++reads === 2) {
   await rename(join(f.root, intent.from), join(f.root, intent.to));
   await writeFile(join(f.root, intent.from), text);
   published = true;
  }
  return result;
 }, candidates, (_, path) => published && path === intent.from ? intent.token : null);
 await replay.open();
 const errors = await replay.recover();
 assert.equal(published, true);
 assert.equal(errors.get(pending.entityId)?.path, intent.from);
 assert.deepEqual(await actions.history(approved.entityId), []);
 await moveReferences(captured ? [actions, candidates] : [actions], intent.from, intent.to, intent.workspaceId, intent);
 assert.equal((await replay.recover()).size, captured ? 0 : 1);
 const saved = await actions.history(approved.entityId);
 assert.equal(saved.length, captured ? 1 : 0);
 if (captured) assert.equal(saved[0].sources[0].path, intent.to);
 else assert.equal((await allRecords(candidates))[0].review.state, 'pending');
});

for (const mode of ['manual edits', 'verified moves', 'no edits']) test(`moves before first write cannot authorize a later detour (${mode})`, async t => {
 const {f, adapter, candidates, actions, review, move} = await interruptedAction(t);
 await move('reference.md', 'other.md');
 await move('other.md', 'reference.md');
 assert.equal((await review.recover()).size, 0);
 const [written] = await allRecords(actions);
 if (mode === 'manual edits') {
  const edited = (await actions.save({...written, sources: [{...written.sources[0], path: 'other.md'}]}, written)).record;
  await actions.save({...edited, sources: written.sources}, edited);
 } else if (mode === 'verified moves') {
  await move('reference.md', 'other.md');
  await move('other.md', 'reference.md');
 }
 await f.removeIndex(); await actions.open(); await candidates.open();
 const [restored] = await allRecords(actions);
 const count = (await actions.history(written.entityId)).length;
 const {replay, inject, verify} = withActionReadWarning(adapter, candidates, restored);
 inject();
 const intent = await captureNoteMove([replay.targets.action, candidates], 'reference.md', 'moved.md', candidates.workspaceId);
 verify();
 await rename(join(f.root, intent.from), join(f.root, intent.to));
 await writeFile(join(f.root, intent.from), text);
 await moveReferences([actions, candidates], intent.from, intent.to, intent.workspaceId, intent);
 await f.removeIndex(); await actions.open();
 if (mode === 'manual edits') assert.deepEqual(await allRecords(actions), [restored]);
 else assert.equal((await allRecords(actions))[0].sources[0].path, intent.to);
 assert.equal((await actions.history(written.entityId)).length, count + (mode === 'manual edits' ? 0 : 1));
});

test('a chosen due date survives interrupted confirmation, rebuild and competing retries', async () => {
 const s = await setup();
 try {
  const proposal = JSON.parse(response('action'));
  proposal.candidates[0].suggestedDate = '2028-02-29';
  const fields = validateResponse(JSON.stringify(proposal), batch)[0];
  const save = async () => (await s.candidates.save({...fields, status:'suggested'})).record;
  const candidate = await save();
  s.f.fail((cmd, args) => cmd === 'actionWrite' && JSON.parse(args.text).review?.state === 'done');
  await assert.rejects(s.review.decide(candidate, 'confirm', {description:'Send revised quote', dueDate:'2028-03-01'}), /Not saved/);
  await s.f.removeIndex();
  const reopened = new CandidateRepository(s.adapter);
  await reopened.open();
  const review = new CandidateReview(s.adapter, reopened);
  await review.open();
  const [pending] = await allRecords(reopened);
  assert.equal(pending.review.state, 'pending');
  assert.equal(pending.review.target.dueDate, '2028-03-01');
  await Promise.all([review.decide(candidate, 'confirm'), review.decide(candidate, 'confirm', {dueDate:null})]);
  const actions = await allRecords(review.targets.action);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].dueDate, '2028-03-01');
  assert.equal(actions[0].description, 'Send revised quote');
  assert.equal(actions[0].sources[0].path, 'reference.md');
  assert.equal((await review.targets.action.history(actions[0].entityId)).length, 1);
  const target = (await review.targets.initiative.save({title:'Quotes', goal:'', progress:'', status:'active', sources:[]})).record;
  const attached = await review.decide(await save(), 'attach', {targetId:target.entityId});
  assert.equal(attached.review.target.dueDate, '2028-02-29');
  const cleared = await review.decide(await save(), 'confirm', {dueDate:null});
  assert.equal(cleared.review.target.dueDate, null);
 } finally { await s.f.close(); }
});
