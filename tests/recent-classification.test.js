import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {Library} from '../web/library.js';
import {InitiativeRepository, endInitiative} from '../web/initiatives.js';
import {ActionRepository} from '../web/actions.js';
import {storageFixture, interruptInitiativeEnding} from './action-adapter.js';

async function open(root, connection) {
  const adapter = async (cmd, args) => cmd === 'read'
    ? {text: await readFile(join(root, args.path), 'utf8')} : connection.adapter(cmd, args);
  const library = new Library(adapter), initiatives = new InitiativeRepository(adapter);
  await library.open();
  await library.sync();
  await initiatives.open();
  return {library, initiatives, workspaceId: library.workspaceId};
}

test('Recent classification retries a partial commit, preserves roles and survives a cold index rebuild', async t => {
  const fixture = await storageFixture();
  t.after(() => fixture.close());
  const original = {'one.md': '# 同名\n\n甲', 'two.md': '# 同名\n\n乙', 'reference.md': '# 未选择'};
  for (const [path, text] of Object.entries(original)) await writeFile(join(fixture.root, path), text);
  const {library, initiatives, workspaceId} = await open(fixture.root, fixture);
  const notes = (await library.query({order: 'recent'})).notes.filter(n => n.path !== 'reference.md');
  const working = {path: 'one.md', role: 'working-note', quote: '甲', fingerprint: 'previous'};
  const {record: project} = await initiatives.save({title: '展览', goal: '', progress: '', status: 'active', sources: [working]});
  const topic = await library.saveTopic('设计');
  const both = {workspaceId, initiatives, initiativeId: project.entityId, topicId: topic.entityId};
  fixture.fail((cmd, args) => cmd === 'actionWrite' && args.path.startsWith('revisions/' + topic.entityId + '/'));
  await assert.rejects(library.linkRecent(notes, both), /Injected storage failure/);
  assert.equal((await initiatives.query()).actions[0].sources.length, 2);
  assert.deepEqual((await library.topics.query()).actions[0].sources, []);
  fixture.fail((cmd, args) => cmd === 'referenceTags' && args.path === 'two.md');
  await assert.rejects(library.linkRecent(notes, both), /Injected storage failure/);
  await library.linkRecent([...notes, notes[0]], both);
  const [linked] = (await initiatives.query()).actions;
  assert.deepEqual(linked.sources[0], working);
  assert.deepEqual(linked.sources.map(s => s.path), ['one.md', 'two.md']);
  assert.equal(linked.sources[1].role, 'reference');
  assert.equal((await initiatives.history(project.entityId)).length, 2);
  assert.equal((await library.topics.history(topic.entityId)).length, 2);
  const paths = async lib => (await lib.query({topic: topic.entityId})).notes.map(n => n.path).sort();
  assert.deepEqual(await paths(library), ['one.md', 'two.md']);
  for (const [path, text] of Object.entries(original)) assert.equal(await readFile(join(fixture.root, path), 'utf8'), text);
  assert.deepEqual((await fixture.adapter('metadata')).notes.map(n => n.path).sort(), Object.keys(original).sort());

  await fixture.removeIndex();
  const next = fixture.connect();
  try {
    const reopened = await open(fixture.root, next);
    assert.deepEqual(await paths(reopened.library), ['one.md', 'two.md']);
    assert.deepEqual((await reopened.initiatives.query()).actions[0].sources, linked.sources);
    const actions = new ActionRepository(next.adapter);
    await actions.open();
    await endInitiative(reopened.initiatives, actions, linked, {});
    assert.equal((await reopened.initiatives.query()).actions[0].status, 'ended');
    assert.deepEqual(await paths(reopened.library), ['one.md', 'two.md']);
  } finally { await next.close(); }
});

test('Recent classification checks the whole selection and destinations before adding any links', async t => {
  const fixture = await storageFixture();
  t.after(() => fixture.close());
  await writeFile(join(fixture.root, 'extra.md'), '# Extra');
  const {library, initiatives, workspaceId} = await open(fixture.root, fixture);
  const {notes} = await library.query();
  const {record: project} = await initiatives.save({title: '一期', goal: '', progress: '', status: 'active'});
  const topic = await library.saveTopic('主题');
  const both = {workspaceId, initiatives, initiativeId: project.entityId, topicId: topic.entityId};
  await assert.rejects(library.linkRecent(notes, {...both, workspaceId: 'another'}));
  await assert.rejects(library.linkRecent(notes, {...both, topicId: 'missing'}));
  await writeFile(join(fixture.root, notes[1].path), '# Replaced');
  await assert.rejects(library.linkRecent(notes, both), /笔记已更改/);
  assert.deepEqual((await initiatives.query()).actions[0].sources, []);
  assert.deepEqual((await library.topics.query()).actions[0].sources, []);
  await library.linkRecent([notes[0]], {workspaceId, initiatives, initiativeId: project.entityId});
  const [updated] = (await initiatives.query()).actions;
  assert.deepEqual(updated.sources.map(s => s.path), [notes[0].path]);
  await interruptInitiativeEnding(fixture, initiatives, updated);
  await assert.rejects(library.linkRecent([notes[0]], both), /已结束/);
  assert.deepEqual((await library.topics.query()).actions[0].sources, []);
  await library.linkRecent([notes[0]], {workspaceId, topicId: topic.entityId});
  assert.deepEqual((await library.query({topic: topic.entityId})).notes.map(n => n.path), [notes[0].path]);
});
