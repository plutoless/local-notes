import test from 'node:test';
import assert from 'node:assert/strict';
import {WorkspaceFavorites} from '../web/library.js';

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
