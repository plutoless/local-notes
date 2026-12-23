import test from 'node:test';
import assert from 'node:assert/strict';
import {initiativeChanges, InitiativeRepository} from '../web/initiatives.js';
import {storageFixture} from './action-adapter.js';

test('local changes follow the progress revision across metadata edits, reload and identical instants', async t => {
  const fixture = await storageFixture();
  t.after(() => fixture.close());
  let now = '2026-12-24T00:01:00+08:00';
  const repository = new InitiativeRepository(fixture.adapter, {now: () => now});
  await repository.open();
  const source = (path, role = 'working-note') => ({path, role, quote: 'Sample', fingerprint: ''});
  const sources = [source('one.md'), source('two.md'), source('one.md'), source('plan.md', 'reference'),
    source('shared.md'), source('shared.md', 'reference')];
  const original = (await repository.save({title: 'Orders', goal: '', status: 'active', progress: 'Approved', sources})).record;
  const instant = Date.parse(now) / 1000;
  const atBoundary = {path: 'one.md', modified: instant};
  const complete = {initiativeId: original.entityId, status: 'completed', modifiedAt: '2026-12-23T16:01:00.001Z'};
  const unrelated = [
    {...complete, initiativeId: 'elsewhere'}, {...complete, initiativeId: null},
    {...complete, modifiedAt: '2026-12-23T16:01:00Z'}
  ];
  const notes = [atBoundary, {path: 'plan.md', modified: instant + 4}, {path: 'other.md', modified: instant + 2}];
  assert.deepEqual(initiativeChanges(original, repository, unrelated, notes), {notes: [], actions: []});

  now = '2026-12-23T16:02:00Z';
  const linked = (await repository.save({...original, sources: [...sources, source('linked.md')]}, original)).record;
  const renamed = (await repository.save({...linked, title: 'New title'}, linked)).record;
  const reopened = new InitiativeRepository(fixture.adapter, {now: () => now});
  await reopened.open();
  const [current] = (await reopened.query({entityId: renamed.entityId})).actions;
  const edited = {...atBoundary, modified: instant + 1};
  const recent = {path: 'two.md', modified: instant + 2};
  const added = {path: 'linked.md', modified: instant - 1};
  const shared = {path: 'shared.md', modified: instant + 3};
  const metadata = [edited, ...notes.slice(1), recent, added, shared];
  const actions = [...unrelated, complete];
  assert.deepEqual(initiativeChanges(current, reopened, actions, metadata), {notes: [recent, edited, added], actions: [complete]});
  assert.deepEqual(initiativeChanges(current, reopened, actions, metadata, {includeDualRole: true}).notes,
    [shared, recent, edited, added]);
  const updated = (await reopened.save({...current, progress: 'Delivered'}, current)).record;
  assert.deepEqual(initiativeChanges(updated, reopened, actions, metadata), {notes: [], actions: []});
});
