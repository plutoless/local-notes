import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {ActionRepository, dailyPlan, effectivePlan, leaveUnplanned, localDay, planToday, validateAction} from '../web/actions.js';
import {storageFixture} from './action-adapter.js';

const friday = '2026-12-18';
const ids = records => records.map(record => record.entityId);

test('the local calendar determines Today, independent of revision timestamps and deadlines', () => {
  assert.equal(localDay(new Date(2026, 0, 2, 0, 1)), '2026-01-02');
  assert.equal(localDay(new Date(2026, 11, 31, 23, 59)), '2026-12-31');
});

test('an ordered pre-plan workspace upgrades without writing dates or recreating handled selections', async t => {
  const fixture = await storageFixture();
  t.after(() => fixture.close());
  const legacy = new ActionRepository(fixture.adapter);
  await legacy.open();
  // Write the original serialized schema, with no plannedDate key even on selected records.
  const seed = async (description, focusPosition) => {
    const action = legacy.prepare({description, focusPosition, status:'in-progress', dueDate:'2026-12-01'});
    delete action.plannedDate;
    const text = JSON.stringify(action);
    await legacy.request('actionWrite', {path:`revisions/${action.entityId}/${action.revision}.json`, text});
    return action;
  };
  const a = await seed('Choose', 8), b = await seed('Leave', -1), c = await seed('Keep', 0);
  const original = join(fixture.root, 'LocalNotesData', 'revisions', a.entityId, a.revision + '.json');
  const reopen = async () => {
    const connection = fixture.connect();
    t.after(() => connection.close());
    const repo = new ActionRepository(connection.adapter);
    await repo.open();
    return repo;
  };
  for (let i = 0; i < 2; i++) {
    const repo = await reopen();
    const plan = await dailyPlan(repo, friday);
    assert.deepEqual(plan.today, []);
    assert.deepEqual(plan.prior, []);
    assert.deepEqual(plan.toPlan, [b,c,a]);
    assert.deepEqual(await repo.history(a.entityId), [a]);
  }
  const repo = await reopen();
  const chosen = (await planToday(repo, a, friday)).record;
  const dropped = (await leaveUnplanned(repo, b)).record;
  assert.deepEqual(chosen.parents, [a.revision]);
  assert.deepEqual(dropped.parents, [b.revision]);
  assert.equal(dropped.plannedDate, null);
  assert.equal(dropped.focusPosition, null);
  await fixture.removeIndex();
  for (let i = 0; i < 2; i++) {
    const fresh = await reopen();
    const plan = await dailyPlan(fresh, friday);
    assert.deepEqual(plan.today, [chosen]);
    assert.deepEqual(plan.toPlan, [c]);
    assert.equal((await fresh.history(b.entityId)).length, 2);
    assert.equal((await fresh.history(a.entityId)).length, 2);
    assert.equal(await readFile(original, 'utf8'), JSON.stringify(a));
  }
});

test('selection is explicit, preserves ordinary edits and expires without changing Action history', async t => {
  const fixture = await storageFixture();
  t.after(() => fixture.close());
  const repo = new ActionRepository(fixture.adapter, {now: () => '2023-03-01T02:00:00Z'});
  await repo.open();
  const original = (await repo.save({description:'Work', status:'in-progress', initiativeId:'research', dueDate:'2026-12-01'})).record;
  const independent = (await repo.save({description:'Undated'})).record;
  await repo.save({description:'Due today', dueDate:friday});
  assert.deepEqual((await dailyPlan(repo, friday)).today, []);
  const selected = (await planToday(repo, original, friday)).record;
  const next = (await planToday(repo, independent, friday)).record;
  assert.equal(selected.plannedDate, friday);
  assert.equal(selected.dueDate, original.dueDate);
  assert.equal(selected.status, original.status);
  assert.equal(selected.initiativeId, original.initiativeId);
  assert.equal(next.dueDate, null);
  await assert.rejects(leaveUnplanned(repo, original), /changed/);
  const edited = (await repo.save({description:'Clarified', status:selected.status, initiativeId:selected.initiativeId, dueDate:selected.dueDate}, selected)).record;
  assert.equal(edited.plannedDate, friday);
  const reopened = new ActionRepository(fixture.adapter);
  await reopened.open();
  assert.deepEqual((await dailyPlan(reopened, friday)).today, [edited, next]);
  const monday = await dailyPlan(reopened, '2026-12-21');
  assert.deepEqual(monday.today, []);
  assert.deepEqual(ids(monday.prior), ids([edited, next]));
  assert.equal((await reopened.history(edited.entityId)).length, 3);
  const removed = (await leaveUnplanned(reopened, next)).record;
  assert.deepEqual(removed.parents, [next.revision]);
  for (const status of ['completed', 'canceled', 'waiting']) {
    const retired = (await reopened.save({...edited, status}, (await reopened.query({entityId:edited.entityId})).actions[0])).record;
    assert.equal(retired.focusPosition, null);
    assert.equal(retired.plannedDate, null);
    await assert.rejects(planToday(reopened, retired, friday));
    await reopened.save({...retired, status:'todo'}, retired);
    assert.deepEqual(await dailyPlan(reopened, friday), {day:friday, today:[], toPlan:[], prior:[]});
  }
  for (const plannedDate of ['2026-02-29', 'not-a-day', '2026-1-1', 42]) {
    assert.throws(() => validateAction({...selected, plannedDate}), /planned date/);
  }
  assert.throws(() => validateAction({...selected, focusPosition:null}), /planned date/);
  assert.throws(() => validateAction({...selected, focusPosition:null, plannedDate:'2026-02-29'}, {fromStorage:true}), /planned date/);
  await assert.rejects(reopened.save({description:'Invalid', plannedDate:'2026-02-29'}), /planned date/);
});

test('legacy edits retain an established day through continuous selection, including reorders', async t => {
  const fixture = await storageFixture();
  t.after(() => fixture.close());
  const repo = new ActionRepository(fixture.adapter);
  await repo.open();
  const seed = async description => (await repo.save({description, plannedDate:friday, focusPosition:4})).record;
  const legacy = async (parent, patch) => {
    const record = {...parent, revision:crypto.randomUUID(), parents:[parent.revision], plannedDate:undefined, ...patch};
    const text = JSON.stringify(record);
    await repo.request('actionWrite', {path:`revisions/${record.entityId}/${record.revision}.json`, text});
    await repo.request('actionWrite', {path:`actions/${record.entityId}.json`, text});
    return JSON.parse(text);
  };
  const initial = await seed('Original');
  const once = await legacy(initial, {description:'Edited'});
  const twice = await legacy(once, {description:'Edited again'});
  const removed = await legacy(await seed('Removed'), {focusPosition:null, plannedDate:friday});
  const retired = await legacy(await seed('Completed'), {status:'completed', focusPosition:null, plannedDate:friday});
  const reselected = await legacy(await legacy(await seed('Reselected'), {focusPosition:null, plannedDate:friday}), {focusPosition:4});
  const changed = await legacy(await seed('Changed order'), {focusPosition:9});
  const reset = await legacy(await legacy(await seed('Reset'), {plannedDate:null}), {});
  await repo.request('actionIndex', {record:twice});
  const cached = new ActionRepository(fixture.adapter);
  await cached.open({cached:true});
  const selected = [{...twice, plannedDate:friday}, {...changed, plannedDate:friday}];
  assert.deepEqual((await dailyPlan(cached, friday)).today, selected);
  for (let i = 0; i < 2; i++) {
    await fixture.removeIndex();
    const fresh = new ActionRepository(fixture.adapter);
    assert.deepEqual((await fresh.open()).warnings, []);
    const plan = await dailyPlan(fresh, friday);
    assert.deepEqual(plan.today, selected);
    assert.deepEqual(ids(plan.toPlan).sort(), ids([reset, reselected]).sort());
    for (const action of [removed, retired]) {
      const row = (await fresh.query({entityId:action.entityId})).actions[0];
      assert.deepEqual(row, {...action, plannedDate:null});
    }
    for (const action of [twice, changed, removed, retired]) {
      const raw = JSON.stringify(action);
      const directory = join(fixture.root, 'LocalNotesData');
      assert.equal(await readFile(join(directory, 'actions', action.entityId + '.json'), 'utf8'), raw);
      assert.equal(await readFile(join(directory, 'revisions', action.entityId, action.revision + '.json'), 'utf8'), raw);
      assert.deepEqual((await fresh.history(action.entityId)).find(row => row.revision === action.revision), action);
    }
  }
  const edited = (await repo.save({description:'Next edit'}, twice)).record;
  assert.equal(edited.plannedDate, friday);
  assert.deepEqual(edited.parents, [twice.revision]);
  const reopened = (await repo.save({description:'Reopened', status:'todo'}, retired)).record;
  assert.equal(reopened.plannedDate, null);
  assert.equal(reopened.focusPosition, null);
  assert.deepEqual((await dailyPlan(repo, friday)).today, [edited, selected[1]]);
});

test('a missing day never crosses a merge, gap or ineligible parent', () => {
  const head = {entityType:'action', status:'todo', revision:'head', parents:['edit'], focusPosition:2};
  const edit = {...head, revision:'edit', parents:['original']};
  const original = {...head, revision:'original', parents:[], plannedDate:friday};
  const fork = {...edit, revision:'sibling', focusPosition:3};
  const branched = new Map([head, edit, fork, original].map(record => [record.revision,record]));
  assert.deepEqual(effectivePlan(head, branched), head);
  for (const parent of [{...edit, parents:['original','other']}, {...edit, parents:['missing']},
    {...edit, status:'waiting'}, {...edit, deleted:true}, {...edit, parents:['head']}]) {
    const history = new Map([head, parent, original].map(record => [record.revision,record]));
    assert.deepEqual(effectivePlan(head, history), head);
  }
});

test('only current conflict tips can recover a shared plan across a complete legacy fork', () => {
  const base = {entityType:'action', status:'todo', revision:'base', parents:[], focusPosition:2, plannedDate:friday};
  const left = {entityType:'action', status:'todo', revision:'left', parents:['base'], focusPosition:2};
  const next = {...left, revision:'next', parents:['left']};
  const right = {...left, revision:'right'};
  const history = (...rows) => new Map([base, left, next, ...rows].map(row => [row.revision, row]));
  assert.deepEqual(effectivePlan(next, history(right)), {...next, plannedDate:friday});
  assert.deepEqual(effectivePlan(left, history(right)), left);
  for (const patch of [{plannedDate:'2026-12-19'}, {plannedDate:null}, {focusPosition:null},
    {focusPosition:3}, {status:'completed'}, {deleted:true}, {parents:['missing']},
    {parents:['base','left']}, {parents:['right']}]) {
    const branch = {...right, ...patch};
    const later = {...right, revision:'later', parents:['right'], focusPosition:branch.focusPosition ?? 2};
    const sibling = {...right, revision:'sibling'};
    assert.deepEqual(effectivePlan(next, history(sibling, branch, later)), next);
  }
  const third = {...right, revision:'third', plannedDate:null};
  assert.deepEqual(effectivePlan(next, history(right, third)), next);
});
