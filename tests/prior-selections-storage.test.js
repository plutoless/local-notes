import test from 'node:test';
import assert from 'node:assert/strict';
import {ActionRepository, leaveUnplanned, planPage, planToday} from '../web/actions.js';
import {storageFixture} from './action-adapter.js';

const friday = '2026-03-06', sunday = '2026-03-08', monday = '2026-03-09';

async function visit(fixture, day, run) {
  const connection = fixture.connect();
  try {
    const repository = new ActionRepository(connection.adapter, {now:() => day + 'T12:00:00.000Z'});
    assert.deepEqual((await repository.open()).warnings, []);
    await run(repository);
  } finally {
    await connection.close();
  }
}

async function select(repository, day, description, fields = {}) {
  const {record} = await repository.save({description, ...fields});
  return (await planToday(repository, record, day)).record;
}

async function checkMonday(repository, {today = [], yesterday = [], earlier = []}) {
  for (const [group, actions] of Object.entries({today, toPlan:[], yesterday, earlier})) {
    assert.deepEqual(await planPage(repository, group, {day:monday}), {actions, hasMore:false}, group);
  }
}

test('Monday orders older selections by planned day before rank, regardless of edits or deadlines', async t => {
  const fixture = await storageFixture();
  t.after(() => fixture.close());
  await visit(fixture, monday, async repository => {
    const add = async (description, plannedDate, focusPosition, dueDate) =>
      (await repository.save({description, plannedDate, focusPosition, dueDate})).record;
    const thursday = await add('Archive', '2026-03-05', 1, monday);
    const first = await add('Check', friday, 2, sunday);
    const second = await add('Send', friday, 3, null);
    const recent = await add('Sign', sunday, 1, friday);
    await checkMonday(repository, {yesterday:[recent], earlier:[first, second, thursday]});
  });
});

test('Sunday re-selection replaces Friday in Monday review; both decisions survive two reopens', async t => {
  const fixture = await storageFixture();
  t.after(() => fixture.close());
  let budget, notes, followUp, review, continued, dismissed;
  const expected = new Map();
  const histories = new Map();
  await visit(fixture, friday, async repository => {
    budget = await select(repository, friday, 'Budget', {status:'in-progress', dueDate:'2026-03-13'});
    notes = await select(repository, friday, 'Minutes', {dueDate:'2026-03-15'});
    followUp = await select(repository, friday, 'Follow up', {dueDate:sunday});
    for (const status of ['completed', 'canceled', 'waiting']) {
      const record = await select(repository, friday, status);
      await repository.save({...record, status}, record);
    }
    await repository.save({description:'Due Monday without selection', dueDate:monday});
  });
  await visit(fixture, sunday, async repository => {
    review = await select(repository, sunday, 'Review', {dueDate:friday});
    notes = (await planToday(repository, notes, sunday)).record;
    // Editing on Sunday must not move the original Friday selection.
    followUp = (await repository.save({...followUp, description:'Follow up on draft'}, followUp)).record;
    for (const action of (await repository.query()).actions) {
      expected.set(action.entityId, action);
      histories.set(action.entityId, await repository.history(action.entityId));
    }
  });
  await visit(fixture, monday, async repository => {
    await checkMonday(repository, {yesterday:[review, notes], earlier:[budget, followUp]});
    continued = (await planToday(repository, budget, monday)).record;
    dismissed = (await leaveUnplanned(repository, notes)).record;
    assert.equal(continued.plannedDate, monday);
    assert.equal(dismissed.plannedDate, null);
    assert.equal(dismissed.focusPosition, null);
    for (const [before, after] of [[budget, continued], [notes, dismissed]]) {
      assert.equal(after.entityId, before.entityId);
      assert.deepEqual(after.parents, [before.revision]);
      assert.equal(after.status, before.status);
      assert.equal(after.dueDate, before.dueDate);
      expected.set(after.entityId, after);
      histories.get(after.entityId).push(after);
    }
  });
  for (const rebuild of [false, true]) {
    if (rebuild) await fixture.removeIndex();
    await visit(fixture, monday, async repository => {
      await checkMonday(repository, {today:[continued], yesterday:[review], earlier:[followUp]});
      const all = await repository.query();
      assert.equal(all.hasMore, false);
      assert.deepEqual(new Set(all.actions), new Set(expected.values()));
      for (const [id, history] of histories) {
        assert.deepEqual(new Set(await repository.history(id)), new Set(history));
      }
    });
  }
});

test('Friday straight to Monday shows each selection once without rolling it forward', async t => {
  const fixture = await storageFixture();
  t.after(() => fixture.close());
  const earlier = [];
  await visit(fixture, friday, async repository => {
    earlier.push(await select(repository, friday, 'First', {dueDate:monday}));
    earlier.push(await select(repository, friday, 'Second', {status:'in-progress'}));
  });
  for (let i = 0; i < 2; i++) {
    await visit(fixture, monday, async repository => {
      await checkMonday(repository, {earlier});
      assert.deepEqual(new Set((await repository.query()).actions), new Set(earlier));
    });
  }
});
