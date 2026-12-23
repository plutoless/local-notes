import test from 'node:test';
import assert from 'node:assert/strict';
import {localDay} from '../web/actions.js';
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
  assert.deepEqual(visible.today.map(item => item.description), ['B']);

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
  assert.deepEqual(state.plan.today, []);
});
