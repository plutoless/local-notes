import assert from 'node:assert/strict';
import {mkdir, readFile, readdir, writeFile} from 'node:fs/promises';
import {dirname, join, relative} from 'node:path';
import {ActionRepository} from '../web/actions.js';
import {storageFixture} from './action-adapter.js';

export async function profiles(t) {
  const a = await storageFixture();
  t.after(() => a.close());
  const b = await storageFixture();
  t.after(() => b.close());
  return [a, b];
}

// A delivery contains all regular files, including hidden files. Never filter
// out private data here: a leak into the synchronized tree must fail the test.
export async function snapshot(profile, privateValues = []) {
  const files = new Map();
  for (const entry of await readdir(profile.root, {recursive:true, withFileTypes:true})) {
    if (entry.isDirectory()) continue;
    assert.ok(entry.isFile(), entry.name);
    const path = relative(profile.root, join(entry.parentPath, entry.name));
    const bytes = await readFile(join(profile.root, path));
    assert.doesNotMatch(path, /\.sqlite|\.db\b|draft|local storage/i);
    for (const value of ['SQLite format 3', ...privateValues]) {
      assert.ok(!path.includes(value) && !bytes.includes(value), 'Private data in ' + path);
    }
    files.set(path, bytes);
  }
  return files;
}

// Overlay only delivered files. The receiver may have its own offline revisions.
export async function deliver(files, profile) {
  for (const [path, bytes] of files) {
    const target = join(profile.root, path);
    await mkdir(dirname(target), {recursive:true});
    await writeFile(target, bytes);
  }
}

// Every call starts a new Swift process and a new repository against the same disk.
export async function reopen(profile, check) {
  const session = profile.connect();
  try {
    const repo = new ActionRepository(session.adapter);
    await repo.open();
    return await check(repo);
  } finally { await session.close(); }
}
