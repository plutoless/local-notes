import test from 'node:test';
import assert from 'node:assert/strict';
import {createCapture, isSavedCapture, recoverCaptureDraft, recoverTaskDraft, recoverTopicCreationDraft} from '../web/task-drafts.js';

function storage(values) {
  const data = {...values};
  Object.defineProperties(data, {
    getItem: {value: key => data[key] ?? null},
    setItem: {value: (key, value) => { data[key] = value; }},
    removeItem: {value: key => { delete data[key]; }}
  });
  globalThis.localStorage = data;
  return data;
}
const legacy = 'action-draft:workspace';
const draft = JSON.stringify({fields:{description:'Uncommitted input'},previous:{entityId:'record-a'}});
test('legacy draft migrates into its workspace and record identity', () => {
  const data = storage({[legacy]:draft});
  const recovered = recoverTaskDraft('action','workspace');
  assert.equal(recovered.key, legacy+':record-a');
  assert.equal(data.getItem(legacy),null);
  assert.equal(data.getItem(recovered.key),draft);
});
test('different legacy and task drafts both survive migration', () => {
  const other = JSON.stringify({fields:{description:'Another uncommitted value'},previous:{entityId:'record-a'}});
  const data = storage({[legacy]:draft,[legacy+':record-a']:other});
  assert.equal(recoverTaskDraft('action','workspace').key,legacy);
  assert.equal(data.getItem(legacy),draft);
  assert.equal(data.getItem(legacy+':record-a'),other);
});
test('a corrupt task draft cannot erase a valid legacy recovery candidate', () => {
  const data = storage({[legacy]:draft,[legacy+':record-a']:'corrupt'});
  assert.equal(recoverTaskDraft('action','workspace').value.fields.description,'Uncommitted input');
  assert.equal(data.getItem(legacy),draft);
  assert.equal(data.getItem(legacy+':record-a'),'corrupt');
});
test('other workspaces and malformed private drafts remain untouched', () => {
  const data = storage({[legacy+':record-a']:'corrupt','action-draft:other:record-a':draft});
  assert.equal(recoverTaskDraft('action','workspace'),null);
  assert.equal(data.getItem('action-draft:other:record-a'),draft);
  assert.equal(data.getItem(legacy+':record-a'),'corrupt');
});

test('Quick Capture recognizes only verified Markdown at the draft target', async () => {
  const draft = {'capture-title': '  Receipt  ', 'capture-body': 'Saved text', 'capture-path': 'Notes/receipt.md'};
  const notes = new Map([['Notes/receipt.md', '# Receipt\n\nSaved text'], ['Other/receipt.md', 'Other contents']]);
  const readNote = async path => {
    if (!notes.has(path)) throw Error('Cannot read target');
    return {text: notes.get(path)};
  };
  assert.equal(await isSavedCapture(draft, readNote), true);
  assert.equal(await isSavedCapture({...draft, 'capture-body': 'Changed text'}, readNote), false);
  assert.equal(await isSavedCapture({...draft, 'capture-path': 'Other/receipt.md'}, readNote), false);
  assert.equal(await isSavedCapture({...draft, 'capture-path': 'Missing/receipt.md'}, readNote), false);
  assert.equal(await isSavedCapture({...draft, 'capture-body': undefined}, readNote), false);
});

test('New Topic releases a verified identity and keeps only newer input', async () => {
  const saved = {name: '  Alpha  ', attempt: {description: 'Alpha'}};
  const verified = async () => true;
  assert.equal(await recoverTopicCreationDraft(saved, verified), null);
  assert.deepEqual(await recoverTopicCreationDraft({...saved, name: ' Beta '}, verified), {name: ' Beta '});
});

test('New Topic preserves unverifiable attempts and pending repairs across draft formats', async () => {
  const attempt = {description: 'Alpha'};
  const draft = {name: 'Alpha', attempt};
  const unavailable = async () => { throw Error('Unreadable revision'); };
  assert.deepEqual(await recoverTopicCreationDraft(draft, unavailable), draft);
  assert.deepEqual(await recoverTopicCreationDraft(draft, async () => false), draft);
  const pending = {...draft, retry: attempt};
  assert.deepEqual(await recoverTopicCreationDraft(pending, async () => true), pending);
  assert.deepEqual(await recoverTopicCreationDraft({name: 'Alpha', retry: attempt}, async () => true), pending);
});

test('Quick Capture gives later input a fresh target only after verifying the interrupted submission', async () => {
  const submitted = {'capture-title':'', 'capture-body':'A', 'capture-path':'Notes/interrupted.md'};
  const newer = {...submitted, 'capture-body':'B', attempt:submitted};
  const read = async path => {
    assert.equal(path, submitted['capture-path']);
    return {text:'# 无标题\n\nA'};
  };
  const recovered = await recoverCaptureDraft(newer, read);
  assert.equal(recovered['capture-body'], 'B');
  assert.notEqual(recovered['capture-path'], submitted['capture-path']);
  assert.equal(recovered.attempt, undefined);
  assert.equal(await recoverCaptureDraft(submitted, read), null);
  assert.deepEqual(await recoverCaptureDraft(newer, async () => ({text:'# Someone else'})), newer);
  // The newer input was never submitted, even if an external edit matches it.
  assert.deepEqual(await recoverCaptureDraft(newer, async () => ({text:'# 无标题\n\nB'})), newer);
  assert.deepEqual(await recoverCaptureDraft(newer, async () => { throw Error('Unavailable'); }), newer);
  const mismatched = {...newer, attempt:{...submitted, 'capture-path':'Notes/other.md'}};
  assert.deepEqual(await recoverCaptureDraft(mismatched, read), mismatched);
});

test('Quick Capture retry rechecks an uncertain target and never writes through a conflict', async () => {
  const original = {'capture-title':'Title', 'capture-body':'First', 'capture-path':'Notes/a.md'};
  const draft = {...original, 'capture-body':'Next', attempt:original};
  const notes = new Map([['Notes/a.md', 'External edit']]);
  const request = async (cmd, {workspaceId, path, text}) => {
    assert.equal(workspaceId, 'original');
    if (cmd === 'read') return {text:notes.get(path)};
    assert.equal(cmd, 'create');
    assert.equal(notes.has(path), false);
    notes.set(path, text);
    throw Error('Lost acknowledgement');
  };
  await assert.rejects(createCapture(draft, 'original', request));
  assert.deepEqual([...notes.values()], ['External edit']);
  notes.set('Notes/a.md', '# Title\n\nFirst');
  await createCapture(draft, 'original', request);
  assert.deepEqual([...notes.values()], ['# Title\n\nFirst', '# Title\n\nNext']);
});
