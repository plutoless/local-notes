import test from 'node:test';
import assert from 'node:assert/strict';
import {WorkspaceFavorites} from '../web/library.js';

function deviceStorage(sizeOf = text => text.length) {
  const values = new Map();
  const size = entries => [...entries].reduce((total, [key, value]) => total + sizeOf(key) + sizeOf(value), 0);
  return {
    limit: Infinity,
    rejectCollections: false,
    getItem(key) { assert.notEqual(key, 'stars'); return values.get(key) ?? null; },
    removeItem(key) { assert.notEqual(key, 'stars'); values.delete(key); },
    setItem(key, value) {
      assert.notEqual(key, 'stars');
      if (this.rejectCollections && key.startsWith('favorites:')) throw Error('Collection temporarily unwritable');
      const after = new Map(values).set(key, value);
      if (size(after) > this.limit) throw Error('Full');
      values.set(key, value);
    },
    get size() { return size(values); }
  };
}

test('a successful move keeps other stars and ignores unstarred sources', () => {
  const storage = deviceStorage();
  const a = new WorkspaceFavorites(storage, 'A'), b = new WorkspaceFavorites(storage, 'B');
  a.toggle('shared.md');
  b.toggle('shared.md');
  b.toggle('keep.md');
  assert.equal(b.prepareMove('unstarred.md', 'new.md'), null);
  b.prepareMove('shared.md', 'moved.md').commit();
  assert.deepEqual(a.paths(), new Set(['shared.md']));
  assert.deepEqual(new WorkspaceFavorites(storage, 'B').paths(), new Set(['keep.md', 'moved.md']));
});

test('an acknowledged transfer is durable immediately when only its collection replacement fits', () => {
  const storage = deviceStorage();
  const favorites = new WorkspaceFavorites(storage, 'A');
  favorites.toggle('a.md');
  storage.limit = storage.size + 2;
  const interrupted = favorites.prepareMove('a.md', 'abc.md');
  assert.deepEqual(new WorkspaceFavorites(storage, 'A').paths(), new Set(['a.md']));
  interrupted.cancel();
  favorites.prepareMove('a.md', 'abc.md').commit();
  assert.deepEqual(new WorkspaceFavorites(storage, 'A').paths(), new Set(['abc.md']));
});

test('pending collection writes preserve successive confirmed moves and allow unrelated unstarred moves', () => {
  const storage = deviceStorage();
  const favorites = new WorkspaceFavorites(storage, 'A');
  favorites.toggle('one.md');
  storage.rejectCollections = true;
  favorites.prepareMove('one.md', 'two.md').commit();
  assert.equal(favorites.prepareMove('other.md', 'new-other.md'), null);
  const failed = favorites.prepareMove('two.md', 'occupied.md');
  assert.deepEqual(new WorkspaceFavorites(storage, 'A').paths(), new Set(['two.md']));
  failed.cancel();
  storage.limit = storage.size + 2;
  favorites.prepareMove('two.md', 'three.md').commit();
  const reopened = new WorkspaceFavorites(storage, 'A');
  assert.deepEqual(reopened.paths(), new Set(['three.md']));
  storage.rejectCollections = false;
  reopened.toggle('three.md');
  assert.deepEqual(new WorkspaceFavorites(storage, 'A').paths(), new Set());
});

test('a new move can reuse space from an abandoned reservation', () => {
  const storage = deviceStorage();
  const favorites = new WorkspaceFavorites(storage, 'A');
  favorites.toggle('a.md');
  storage.rejectCollections = true;
  favorites.prepareMove('a.md', 'b.md');
  storage.rejectCollections = false;
  storage.limit = storage.size;
  const reopened = new WorkspaceFavorites(storage, 'A');
  assert.deepEqual(reopened.paths(), new Set(['a.md']));
  reopened.prepareMove('a.md', 'bb.md').commit();
  assert.deepEqual(new WorkspaceFavorites(storage, 'A').paths(), new Set(['bb.md']));
});

test('a second same-length rename still fits after a longer acknowledged transfer at quota', () => {
  const storage = deviceStorage();
  const favorites = new WorkspaceFavorites(storage, 'ws');
  const first = 'b'.repeat(60) + '.md', second = 'c'.repeat(60) + '.md';
  favorites.toggle('a.md');
  storage.limit = 141;
  favorites.prepareMove('a.md', first).commit();
  assert.deepEqual(new WorkspaceFavorites(storage, 'ws').paths(), new Set([first]));
  favorites.prepareMove(first, second).commit();
  assert.deepEqual(new WorkspaceFavorites(storage, 'ws').paths(), new Set([second]));
});

test('wide-character paths reserve durable capacity before accepting a starred move', () => {
  const webkitBytes = text => text.length * (/[^\u0000-\u00ff]/.test(text) ? 2 : 1);
  const storage = deviceStorage(webkitBytes);
  const favorites = new WorkspaceFavorites(storage, 'A');
  favorites.toggle('a.md');
  storage.limit = storage.size;
  for (const sameLength of ['é.md', '星.md']) {
    favorites.prepareMove('a.md', sameLength).commit();
    assert.deepEqual(new WorkspaceFavorites(storage, 'A').paths(), new Set([sameLength]));
    favorites.prepareMove(sameLength, 'a.md').commit();
  }
  assert.throws(() => favorites.prepareMove('a.md', '星🌟.md'), /Full/);
  assert.deepEqual(new WorkspaceFavorites(storage, 'A').paths(), new Set(['a.md']));

  storage.limit += 32;
  favorites.prepareMove('a.md', '星🌟.md').commit();
  assert.deepEqual(new WorkspaceFavorites(storage, 'A').paths(), new Set(['星🌟.md']));
  storage.limit = storage.size;
  favorites.prepareMove('星🌟.md', '月🌙.md').commit();
  assert.deepEqual(new WorkspaceFavorites(storage, 'A').paths(), new Set(['月🌙.md']));
});
