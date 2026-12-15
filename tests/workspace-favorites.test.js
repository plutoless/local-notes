import test from 'node:test';
import assert from 'node:assert/strict';
import {NoteMoveJournal, WorkspaceFavorites} from '../web/library.js';

test('moving a favorite preserves other stars and never promotes an unstarred note', () => {
  const values = new Map();
  const storage = {
    getItem(key) { assert.notEqual(key, 'stars'); return values.get(key) ?? null; },
    setItem(key, value) { assert.notEqual(key, 'stars'); values.set(key, value); }
  };
  const a = new WorkspaceFavorites(storage, 'workspace-a');
  const b = new WorkspaceFavorites(storage, 'workspace-b');
  a.toggle('shared.md');
  b.toggle('shared.md');
  b.toggle('keep.md');
  b.moved('unstarred.md', 'new.md');
  b.moved('shared.md', 'moved.md');
  assert.deepEqual(a.paths(), new Set(['shared.md']));
  assert.deepEqual(new WorkspaceFavorites(storage, 'workspace-b').paths(), new Set(['keep.md', 'moved.md']));
});

test('a saved link-only repair stays independent of Favorites after upgrading', () => {
  const values = new Map([['pending-note-move:A', '{"from":"a.md","to":"b.md"}']]);
  const storage = {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key)
  };
  const journal = new NoteMoveJournal(storage);
  const older = journal.pending('A');
  assert.deepEqual(older.tasks, ['links']);
  journal.start('B', 'a.md', 'b.md');
  journal.finish('B', journal.pending('B'), 'links');
  const reopened = new NoteMoveJournal(storage);
  assert.deepEqual(reopened.pending('B').tasks, ['favorite']);
  reopened.finish('B', reopened.pending('B'), 'favorite');
  assert.equal(reopened.pending('B'), null);
  assert.deepEqual(reopened.pending('A'), older);
});

test('a longer favorite can move when only its collection replacement fits', () => {
  const values = new Map();
  let limit = Infinity;
  const storage = {
    getItem: key => values.get(key) ?? null,
    setItem(key, value) {
      const next = new Map(values).set(key, value);
      const size = [...next].reduce((total, [key, value]) => total + key.length + value.length, 0);
      if (size > limit) throw Error('Full');
      values.set(key, value);
    },
    removeItem: key => values.delete(key)
  };
  const journal = new NoteMoveJournal(storage);
  const favorites = new WorkspaceFavorites(storage, 'A');
  favorites.toggle('a.md');
  limit = [...values].reduce((total, [key, value]) => total + key.length + value.length, 2);
  const cancel = journal.prepareFavorite('A', 'a.md', 'abc.md', favorites);
  assert.deepEqual(favorites.paths(), new Set(['a.md']));
  cancel();
  assert.deepEqual(new WorkspaceFavorites(storage, 'A').paths(), new Set(['a.md']));
  journal.prepareFavorite('A', 'a.md', 'abc.md', favorites);
  journal.start('A', 'a.md', 'abc.md');
  favorites.moved('a.md', 'abc.md');
  assert.deepEqual(new WorkspaceFavorites(storage, 'A').paths(), new Set(['abc.md']));
});
