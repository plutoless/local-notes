import test from 'node:test';
import assert from 'node:assert/strict';
import {ActionRepository, localDay} from '../web/actions.js';
import {storageFixture} from './action-adapter.js';
import {homePlan} from '../web/today-sidebar.js';

const record = description => ({description, status: 'todo', focusPosition: 1, plannedDate: localDay()});
const results = (...actions) => ({actions, hasMore: false});

test('a late plan or failure cannot replace a newer workspace or reveal the sidebar while writing', async t => {
  const old = Promise.withResolvers();
  const started = Promise.withResolvers();
  let current = {query: () => { started.resolve(); return old.promise; }};
  let visible;
  const sidebar = homePlan(() => current, plan => { visible = plan; });
  t.after(sidebar.release);
  const opening = sidebar.refresh();
  await started.promise;
  current = {query: () => results(record('B'))};
  await sidebar.refresh();
  old.resolve(results(record('A')));
  await opening;
  assert.deepEqual(visible.actions.map(item => item.description), ['B']);

  const late = Promise.withResolvers();
  const reading = Promise.withResolvers();
  current = {query: () => { reading.resolve(); return late.promise; }};
  const pending = sidebar.refresh();
  await reading.promise;
  sidebar.release();
  late.reject(Error('abandoned query'));
  await pending;
  assert.equal(visible, null);
});

test('an unavailable plan is distinct from an empty day and can be retried', async t => {
  let offline = true, state;
  const sidebar = homePlan(() => ({query() {
    if (offline) throw Error('unavailable');
    return results();
  }}), (plan, failed) => { state = {plan, failed}; });
  t.after(sidebar.release);
  await sidebar.refresh();
  assert.equal(state.failed, true);
  offline = false;
  await sidebar.refresh();
  assert.deepEqual(state.plan.actions, []);
});

test('home reads a single Today preview without fetching prior selections', async t => {
  const fixture = await storageFixture();
  t.after(fixture.close);
  const responses = [];
  const repository = new ActionRepository(async (command, request) => {
    const response = await fixture.adapter(command, request);
    if (command === 'actionQuery') responses.push(response.actions);
    return response;
  });
  await repository.open();
  const day = localDay();
  for (let i = 0; i < 105; i++) {
    await repository.save({description: 'Earlier ' + i, plannedDate: '2000-01-01', focusPosition: i});
  }
  for (let i = 0; i < 9; i++) {
    await repository.save({description: 'Current ' + i, plannedDate: day, focusPosition: i + 200});
  }
  // A cached start must reconcile the index before selecting today's preview.
  await repository.open({cached: true});
  responses.length = 0;
  let plan;
  const sidebar = homePlan(() => repository, current => { plan = current; });
  t.after(sidebar.release);
  await sidebar.refresh();
  assert.deepEqual(responses.map(page => page.length), [7]);
  assert.equal(repository.needsRefresh, false);
  assert.deepEqual(plan.actions.map(action => action.description), Array.from({length: 7}, (_, i) => 'Current ' + i));
  assert.equal(plan.hasMore, true);
});
