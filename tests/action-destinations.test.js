import test from 'node:test';
import assert from 'node:assert/strict';
import {ActionRepository} from '../web/actions.js';
import {InitiativeRepository, allRecords, endInitiative, saveActionAssignment} from '../web/initiatives.js';
import {storageFixture} from './action-adapter.js';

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
  async function interruptEnding(target) {
    fixture.fail((cmd, args) => cmd === 'actionWrite' && args.path === `initiatives/${target.entityId}.json`, 2);
    await assert.rejects(initiatives.save({...target, status: 'ended'}, target), /recovery pending/);
    assert.equal((await initiatives.query({entityId: target.entityId})).actions[0].status, 'active');
    assert.ok((await initiatives.history(target.entityId)).some(record => record.status === 'ended'));
  }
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
