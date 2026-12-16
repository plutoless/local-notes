import test from 'node:test';
import {unlink} from 'node:fs/promises';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {Library} from '../web/library.js';
import {storageFixture} from './action-adapter.js';

test('topic list failure after commit retries the same revision without duplicate topics', async () => {
  const fixture = await storageFixture();
  try {
    const library = new Library(fixture.adapter); await library.open();
    fixture.fail(cmd => cmd === 'actionQuery');
    let failure;
    try { await library.saveTopic('保留已提交主题'); } catch (error) { failure = error; }
    assert.equal(failure?.revisionSaved, true);
    assert.ok(failure.record.entityId);
    await library.saveTopic('保留已提交主题', null, failure.record);
    assert.equal(library.records.length, 1);
    assert.equal(library.records[0].entityId, failure.record.entityId);
    assert.equal(library.records[0].revision, failure.record.revision);
  } finally { await fixture.close(); }
});


test('contextual topic creation commits its source with the topic and rejects duplicate names', async () => {
  const fixture = await storageFixture();
  try {
    const library = new Library(fixture.adapter); await library.open();
    const note = {path: 'reference.md', fingerprint: 'fnv1a32:12345678'};
    const record = await library.saveTopic('合成主题', null, null, note);
    assert.deepEqual(record.sources, [{...note, quote: ''}]);
    await assert.rejects(library.saveTopic(' 合成主题 ', null, null, note), /同名主题/);
    assert.equal(library.records.length, 1);
    assert.equal((await library.topics.query({entityId: record.entityId})).actions[0].sources[0].path, note.path);
  } finally { await fixture.close(); }
});

test('contextual topic index failure retries the same linked immutable revision', async () => {
  const fixture = await storageFixture();
  try {
    const library = new Library(fixture.adapter); await library.open();
    const note = {path: 'reference.md', fingerprint: 'fnv1a32:12345678'};
    fixture.fail(cmd => cmd === 'referenceTags');
    let failure;
    try { await library.saveTopic('恢复关联', null, null, note); } catch (error) { failure = error; }
    assert.equal(failure?.revisionSaved, true);
    const recovered = await library.saveTopic('恢复关联', null, failure.record, note);
    assert.equal(recovered.revision, failure.record.revision);
    assert.equal(library.records.length, 1);
    assert.equal(recovered.sources.length, 1);
  } finally { await fixture.close(); }
});

function loseFirstRevisionReply(adapter) {
  let pending = true;
  return async (cmd, args) => {
    const result = await adapter(cmd, args);
    if (pending && cmd === 'actionWrite' && args.path.startsWith('revisions/')) {
      pending = false;
      throw Error('Acknowledgement lost');
    }
    return result;
  };
}

test('retry after an error acknowledging the first Topic revision recovers its durable identity', async () => {
  const fixture = await storageFixture();
  try {
    let attempt;
    const library = new Library(loseFirstRevisionReply(fixture.adapter));
    await library.open();
    const save = () => library.saveTopic('Retry Topic', null, attempt, null, record => { attempt = record; });
    await assert.rejects(save(), /Acknowledgement lost/);
    const committed = attempt;
    assert.deepEqual(await library.topics.history(committed.entityId), [committed]);
    assert.deepEqual((await library.topics.query()).actions, []);
    await save();
    const reopened = new Library(fixture.adapter);
    await reopened.open();
    assert.deepEqual(reopened.records.map(record => record.entityId), [committed.entityId]);
    assert.deepEqual(await reopened.topics.history(committed.entityId), [committed]);
  } finally { await fixture.close(); }
});

test('a pre-write retry respects a same-name Topic recovered from another durable revision', async () => {
  const fixture = await storageFixture();
  try {
    const library = new Library(fixture.adapter);
    await library.open();
    let attempt;
    const save = () => library.saveTopic('Existing title', null, attempt, null, record => { attempt = record; });
    fixture.fail(cmd => cmd === 'actionWrite');
    await assert.rejects(save(), /Injected storage failure/);

    const other = new Library(loseFirstRevisionReply(fixture.adapter));
    await other.open();
    await assert.rejects(other.saveTopic('Existing title'), /Acknowledgement lost/);
    assert.deepEqual((await library.topics.query()).actions, []);
    await assert.rejects(save(), /同名主题/);
    assert.equal((await library.topics.query()).actions.length, 1);
    assert.deepEqual(await library.topics.history(attempt.entityId), []);
  } finally { await fixture.close(); }
});

test('a deliberate creation after discarding a lost receipt still rejects the committed name', async () => {
  const fixture = await storageFixture();
  try {
    let committed;
    const library = new Library(loseFirstRevisionReply(fixture.adapter));
    await library.open();
    await assert.rejects(library.saveTopic('Existing title', null, null, null, record => { committed = record; }), /Acknowledgement lost/);
    assert.deepEqual((await library.topics.query()).actions, []);
    await assert.rejects(library.saveTopic(' Existing title '), /同名主题/);
    assert.deepEqual((await library.topics.query()).actions, [committed]);
  } finally { await fixture.close(); }
});

test('verified Topic drafts require the saved revision to represent the attempted input', async () => {
  const fixture = await storageFixture();
  try {
    const library = new Library(fixture.adapter);
    await library.open();
    const attempt = await library.saveTopic('Alpha');
    assert.equal(await library.topics.creationCommitted(attempt), true);
    await assert.rejects(library.topics.creationCommitted({...attempt, description: 'Beta'}), /does not match/);
  } finally { await fixture.close(); }
});

test('a Topic recovered during save cannot be renamed by an edited New Topic attempt', async () => {
  const fixture = await storageFixture();
  try {
    const library = new Library(fixture.adapter);
    await library.open();
    const alpha = await library.saveTopic('Alpha');
    // The immutable revision can arrive or be repaired after the drawer checks it.
    await unlink(join(fixture.root, 'LocalNotesData', 'revisions', alpha.entityId, alpha.revision + '.json'));
    assert.equal(await library.topics.creationCommitted(alpha), false);
    const beta = await library.saveTopic('Beta', null, alpha);
    assert.notEqual(beta.entityId, alpha.entityId);
    const reopened = new Library(fixture.adapter);
    await reopened.open();
    assert.deepEqual(reopened.records.find(record => record.entityId === alpha.entityId), alpha);
    assert.deepEqual(reopened.records.find(record => record.entityId === beta.entityId), beta);
  } finally { await fixture.close(); }
});

test('a pre-upgrade New Topic draft based on Alpha keeps Beta without overwriting Alpha', async () => {
  const fixture = await storageFixture();
  try {
    const library = new Library(fixture.adapter);
    await library.open();
    const alpha = await library.saveTopic('Alpha');
    // Older drawers could remember an edited child of Alpha before the Beta write failed.
    const attempt = library.topics.prepare({description: 'Beta'}, alpha);
    assert.equal(await library.topics.creationCommitted(attempt), false);
    const beta = await library.saveTopic('Beta', null, attempt);
    assert.notEqual(beta.entityId, alpha.entityId);
    assert.deepEqual(beta.parents, []);
    const reopened = new Library(fixture.adapter);
    await reopened.open();
    assert.deepEqual(await reopened.topics.history(alpha.entityId), [alpha]);
    assert.deepEqual(await reopened.topics.history(beta.entityId), [beta]);
  } finally { await fixture.close(); }
});
