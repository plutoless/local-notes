import test from 'node:test';
import assert from 'node:assert/strict';
import {ActionRepository} from '../web/actions.js';
import {InitiativeRepository, allRecords, endInitiative, saveActionAssignment} from '../web/initiatives.js';
import {interruptInitiativeEnding, storageFixture} from './action-adapter.js';

async function workspace(t) {
  const fixture = await storageFixture();
  t.after(() => fixture.close());
  const actions = new ActionRepository(fixture.adapter), initiatives = new InitiativeRepository(fixture.adapter);
  await initiatives.open();
  await actions.open();
  const initiative = async (title, status = 'active') =>
    (await initiatives.save({title, status, goal: '', progress: ''})).record;
  const create = (fields, attempt, remember = () => {}) => saveActionAssignment(actions, initiatives, fields, {attempt, remember});
  const assign = (action, target) => saveActionAssignment(actions, initiatives, {...action, initiativeId: target.entityId}, {previous: action});
  const interruptEnding = target => interruptInitiativeEnding(fixture, initiatives, target);
  return {fixture, actions, initiatives, initiative, create, assign, interruptEnding};
}

const move = (action, target) => ({[action.entityId]: {kind: 'move', revision: action.revision, target: target.entityId}});

test('an Ended revision ahead of the index refuses new, reassigned and transferred Actions together', async t => {
  const {actions, initiatives, initiative, create, assign, interruptEnding} = await workspace(t);
  const source = await initiative('Source'), target = await initiative('Destination');
  const independent = (await create({description: 'Independent'})).record;
  const attached = (await create({description: 'Transfer', initiativeId: source.entityId})).record;
  await interruptEnding(target);
  const results = await Promise.allSettled([
    create({description: 'New', initiativeId: target.entityId}),
    assign(independent, target),
    endInitiative(initiatives, actions, source, move(attached, target))
  ]);
  await initiatives.open();
  await actions.open();
  const records = await allRecords(actions);
  assert.deepEqual(records.filter(record => record.initiativeId === target.entityId).map(record => record.description).sort(), []);
  assert.deepEqual(records.sort((a, b) => a.description.localeCompare(b.description)), [independent, attached]);
  assert.deepEqual((await initiatives.query({entityId: source.entityId})).actions, [source]);
  assert.equal((await initiatives.query({entityId: target.entityId})).actions[0].status, 'ended');
  for (const result of results) assert.equal(result.status, 'rejected');
});

test('an ending transfer rechecks its destination after an earlier disposition commits', async t => {
  const {actions, initiatives, initiative, create, interruptEnding} = await workspace(t);
  const source = await initiative('Source'), target = await initiative('Destination'), replacement = await initiative('Later', 'later');
  for (const description of ['First', 'Second']) await create({description, initiativeId: source.entityId});
  const [first, second] = await actions.recoverMembers(source.entityId);
  const decisions = {[first.entityId]: {kind: 'completed', revision: first.revision}, ...move(second, target)};
  const receipts = [];
  let change;
  const ending = endInitiative(initiatives, actions, source, decisions, source, record => {
    receipts.push(record);
    if (record.entityId === first.entityId) change = actions.serialize(() => interruptEnding(target));
  });
  await assert.rejects(ending, /ended Initiative/);
  await change;
  await actions.open(); await initiatives.open();
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].status, 'completed');
  assert.deepEqual(await actions.recoverMembers(source.entityId), [receipts[0], second]);
  assert.deepEqual(await actions.history(second.entityId), [second]);
  assert.deepEqual((await initiatives.query({entityId: source.entityId})).actions, [source]);

  await endInitiative(initiatives, actions, source, {[first.entityId]: {revision: receipts[0].revision}, ...move(second, replacement)});
  await actions.open(); await initiatives.open();
  assert.deepEqual((await actions.query({entityId: first.entityId})).actions, receipts);
  assert.equal((await actions.history(first.entityId)).length, 2);
  assert.equal((await actions.recoverMembers(replacement.entityId))[0].entityId, second.entityId);
  assert.equal((await initiatives.query({entityId: source.entityId})).actions[0].status, 'ended');
});

for (const route of ['transfer', 'create', 'reassign']) test(`local ending waits for an in-flight ${route} to its destination`, async t => {
  const {fixture, actions, initiatives, initiative} = await workspace(t);
  const source = await initiative('Source'), target = await initiative('Destination');
  const previous = (await actions.save({description: 'Existing', initiativeId: source.entityId})).record;
  const writing = Promise.withResolvers(), release = Promise.withResolvers();
  const writer = new ActionRepository(async (cmd, args) => {
    if (cmd === 'actionWrite' && args.path.startsWith('revisions/')) {
      writing.resolve();
      await release.promise;
    }
    return fixture.adapter(cmd, args);
  });
  await writer.open();
  const operation = route === 'transfer'
    ? endInitiative(initiatives, writer, source, move(previous, target))
    : saveActionAssignment(writer, initiatives, {description: 'Incoming', initiativeId: target.entityId},
      {previous: route === 'reassign' ? previous : null, remember: () => {}});
  await Promise.race([writing.promise, operation]);
  // Drain any closing requests up to the first point where the closer waits on the writer.
  let request;
  const adapter = (...args) => request = fixture.adapter(...args);
  const closer = new InitiativeRepository(adapter), members = new ActionRepository(adapter);
  await closer.open(); await members.open();
  const closing = Promise.allSettled([endInitiative(closer, members, target, {})]);
  let served;
  do {
    served = request;
    await served;
    await new Promise(resolve => setImmediate(resolve));
  } while (served !== request);
  release.resolve();
  await operation;
  const [result] = await closing;
  assert.equal(result.status, 'rejected');
  assert.match(result.reason.message, /every unfinished action/);
  await members.open(); await closer.open();
  assert.equal((await members.recoverMembers(target.entityId)).length, 1);
  assert.deepEqual((await closer.query({entityId: target.entityId})).actions, [target]);
});

for (const route of ['create', 'reassign', 'transfer']) test(`queued ${route} uses the durable destination and permits a replacement`, async t => {
  const {actions, initiatives, initiative, create, assign, interruptEnding} = await workspace(t);
  const source = await initiative('Source'), target = await initiative('Destination'), replacement = await initiative('Replacement');
  const original = route === 'create' ? null : (await create({description: 'Retain', status: 'waiting', initiativeId: source.entityId})).record;
  const submit = destination => {
    if (route === 'create') return create({description: 'Retain', status: 'waiting', initiativeId: destination.entityId});
    if (route === 'reassign') return assign(original, destination);
    return endInitiative(initiatives, actions, source, move(original, destination));
  };
  const gate = Promise.withResolvers();
  actions.serialize(() => gate.promise);
  const queued = submit(target);
  try { await interruptEnding(target); }
  finally { gate.resolve(); }
  await assert.rejects(queued, /ended Initiative/);
  await actions.open(); await initiatives.open();
  assert.deepEqual(await allRecords(actions), original ? [original] : []);
  assert.deepEqual((await initiatives.query({entityId: source.entityId})).actions, [source]);
  await submit(replacement);
  await actions.open(); await initiatives.open();
  const [saved] = await allRecords(actions);
  assert.equal(saved.description, 'Retain');
  assert.equal(saved.status, 'waiting');
  assert.equal(saved.initiativeId, replacement.entityId);
  assert.equal((await actions.history(saved.entityId)).length, original ? 2 : 1);
  assert.equal((await initiatives.query({entityId: source.entityId})).actions[0].status, route === 'transfer' ? 'ended' : 'active');
});

test('missing, deleted, conflicted and unreadable destinations cannot authorize assignments', async t => {
  const {fixture, actions, initiatives, initiative, create, assign} = await workspace(t);
  const source = await initiative('Source'), target = await initiative('Destination');
  const original = (await create({description: 'Keep', initiativeId: source.entityId})).record;
  async function refused(destination) {
    await assert.rejects(create({description: 'New', initiativeId: destination.entityId}), /destination is unavailable/);
    await assert.rejects(assign(original, destination), /destination is unavailable/);
    await assert.rejects(endInitiative(initiatives, actions, source, move(original, destination)), /destination is unavailable/);
  }
  await refused({entityId: crypto.randomUUID()});
  fixture.fail((cmd, args) => cmd === 'actionFiles' && args.entityType === 'initiative', 3);
  await refused(target);
  const deleted = await initiative('Removed');
  await initiatives.remove(deleted);
  await refused(deleted);
  const peer = initiatives.prepare({...target, status: 'later'}, target);
  await initiatives.save({...target, title: 'Locally changed'}, target);
  await fixture.adapter('actionWrite', {workspaceId: peer.workspaceId, entityType: 'initiative',
    path: `revisions/${peer.entityId}/${peer.revision}.json`, text: JSON.stringify(peer)});
  await refused(target);
  await actions.open(); await initiatives.open();
  assert.equal((await initiatives.query({entityId: target.entityId})).actions[0].syncState, 'conflict');
  assert.deepEqual((await initiatives.query({entityId: source.entityId})).actions, [source]);
  assert.deepEqual(await allRecords(actions), [original]);
  assert.deepEqual(await actions.history(original.entityId), [original]);
  await assign(original, await initiative('Replacement', 'later'));
});

for (const route of ['create', 'reassign']) test(`a durable ${route} receipt cannot replay an assignment after ending`, async t => {
  const {fixture, actions, initiatives, initiative, create} = await workspace(t);
  const target = await initiative('Destination');
  const previous = route === 'create' ? null : (await create({description: 'Initial'})).record;
  const fields = {description: 'Review', initiativeId: target.entityId};
  fixture.fail((cmd, args) => cmd === 'actionWrite' && args.path.startsWith('actions/'), 2);
  const error = await saveActionAssignment(actions, initiatives, fields, {previous, remember: () => {}}).catch(error => error);
  assert.equal(error.revisionSaved, true);
  const attempt = error.record;
  await endInitiative(initiatives, actions, target, {[attempt.entityId]: {kind: 'completed', revision: attempt.revision}});
  const receipt = await saveActionAssignment(actions, initiatives, fields, {previous: attempt, attempt, remember: () => assert.fail()});
  assert.equal(receipt.recovered, true);
  assert.equal(receipt.record.status, 'completed');
  await actions.open(); await initiatives.open();
  assert.deepEqual(await allRecords(actions), [receipt.record]);
  assert.equal((await actions.history(attempt.entityId)).length, previous ? 3 : 2);
  assert.equal((await initiatives.query({entityId: target.entityId})).actions[0].status, 'ended');
});

test('an unwritten creation attempt still needs an eligible destination on retry', async t => {
  const {fixture, actions, initiatives, initiative, create, interruptEnding} = await workspace(t);
  const target = await initiative('Destination'), replacement = await initiative('Later', 'later');
  const fields = {description: 'Keep the draft', initiativeId: target.entityId};
  let attempt;
  const remember = record => { attempt = record; };
  fixture.fail((cmd, args) => cmd === 'actionWrite' && args.path.startsWith('revisions/'));
  await assert.rejects(create(fields, null, remember), /Not saved/);
  const original = attempt;
  await interruptEnding(target);
  await assert.rejects(create(fields, attempt, remember), /ended Initiative/);
  assert.deepEqual(await actions.history(original.entityId), []);
  const {record} = await create({...fields, initiativeId: replacement.entityId}, attempt, remember);
  await actions.open(); await initiatives.open();
  assert.equal(record.entityId, original.entityId);
  assert.equal(record.initiativeId, replacement.entityId);
  assert.deepEqual(await allRecords(actions), [record]);
  assert.deepEqual(await actions.history(original.entityId), [record]);
});

test('a lost immutable reassignment reply leaves a receipt that survives ending', async t => {
  const {fixture, actions, initiatives, initiative, create} = await workspace(t);
  const previous = (await create({description: 'Independent'})).record;
  const target = await initiative('Destination');
  const fields = {description: 'Assign', initiativeId: target.entityId};
  const writer = new ActionRepository(async (cmd, args) => {
    const result = await fixture.adapter(cmd, args);
    if (cmd === 'actionWrite' && args.path.startsWith(`revisions/${previous.entityId}/`)) throw Error('Lost revision reply');
    return result;
  });
  await writer.open();
  let attempt;
  await assert.rejects(saveActionAssignment(writer, initiatives, fields, {previous, remember: record => { attempt = record; }}), /Lost revision reply/);
  const [assigned] = await actions.recoverMembers(target.entityId);
  assert.deepEqual(attempt, assigned);
  await endInitiative(initiatives, actions, target, {[assigned.entityId]: {kind: 'completed', revision: assigned.revision}});
  const receipt = await saveActionAssignment(actions, initiatives, fields, {previous, attempt});
  assert.equal(receipt.recovered, true);
  assert.equal(receipt.record.status, 'completed');
  assert.equal((await actions.history(previous.entityId)).length, 3);
});

test('an unrelated Action under the attempted revision ID is not an assignment receipt', async t => {
  const {fixture, actions, initiatives, initiative, create} = await workspace(t);
  const previous = (await create({description: 'Independent'})).record;
  const target = await initiative('Destination');
  const fields = {description: 'Assign', initiativeId: target.entityId};
  let attempt;
  fixture.fail((cmd, args) => cmd === 'actionWrite' && args.path.startsWith('revisions/'));
  await assert.rejects(saveActionAssignment(actions, initiatives, fields, {previous, remember: record => { attempt = record; }}), /Not saved/);
  const unrelated = {...attempt, description: 'Other edit', initiativeId: null};
  await fixture.adapter('actionWrite', {workspaceId: attempt.workspaceId, entityType: 'action',
    path: `revisions/${attempt.entityId}/${attempt.revision}.json`, text: JSON.stringify(unrelated)});
  await assert.rejects(saveActionAssignment(actions, initiatives, fields, {previous, attempt}), /does not match/);
  await assert.rejects(actions.creationCommitted(attempt), /does not match/);
  await actions.open();
  assert.deepEqual(await allRecords(actions), [unrelated]);
});
