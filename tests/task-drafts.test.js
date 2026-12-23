import test from 'node:test';
import assert from 'node:assert/strict';
import {captureDraftKey, createCapture, isSavedCapture, recoverCaptureDraft, recoverTaskDraft, recoverTopicCreationDraft, resumeCapture, startTemporaryCapture} from '../web/task-drafts.js';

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

const original = {'capture-title':'Meeting', 'capture-body':'A', 'capture-path':'Notes/meeting.md'};
const absent = async () => { throw Object.assign(Error('Missing'), {code:'ENOENT'}); };
const owns = () => true;

test('a pre-upgrade capture keeps its original identity alongside one private interruption', async () => {
  const key = 'capture-draft:workspace';
  const legacy = JSON.stringify(original);
  const data = storage({[key]:legacy, [key + ':initiative']:'unrelated'});
  const first = await resumeCapture('workspace', absent, owns);
  assert.equal(first.key, key);
  assert.deepEqual(first.draft, original);
  const next = startTemporaryCapture('workspace', first.draft);
  assert.notEqual(next.draft['capture-path'], original['capture-path']);
  assert.throws(() => startTemporaryCapture('workspace', original));
  assert.deepEqual(await resumeCapture('workspace', absent, owns), next);
  assert.equal((await resumeCapture('other', absent, owns)).draft, null);
  assert.equal(data[key], legacy);
  assert.equal(data[key + ':initiative'], 'unrelated');
});

test('a delayed recovery cannot retire a replacement or act after a handoff', async () => {
  const key = captureDraftKey('workspace', true);
  const b = {...original, 'capture-path':'Notes/b.md'};
  const data = storage({[key]:JSON.stringify(b)});
  const saved = {text:'# Meeting\n\nA'};
  assert.equal(await resumeCapture('workspace', async () => saved, () => false), undefined);
  assert.deepEqual(JSON.parse(data[key]), b);
  const later = JSON.stringify({...b, 'capture-body':'later'});
  await assert.rejects(resumeCapture('workspace', async () => {
    data.setItem(key, later);
    return saved;
  }, owns));
  assert.equal(data[key], later);
});

test('an interrupted temporary save retains newer input before returning to an unchanged original', async () => {
  const key = captureDraftKey('workspace'), temporary = captureDraftKey('workspace', true);
  const attempt = {...original, 'capture-title':'', 'capture-body':'B', 'capture-path':'Notes/b.md'};
  const later = {...attempt, 'capture-body':'More', attempt};
  const data = storage({[key]:JSON.stringify(original), [temporary]:JSON.stringify(later)});
  const conflict = await resumeCapture('workspace', async () => ({text:'External change'}), owns);
  assert.deepEqual(conflict.draft, later);
  const resumed = await resumeCapture('workspace', async () => ({text:'# 无标题\n\nB'}), owns);
  assert.equal(resumed.temporary, true);
  assert.notEqual(resumed.draft['capture-path'], attempt['capture-path']);
  assert.deepEqual(JSON.parse(data[temporary]), resumed.draft);
  const back = await resumeCapture('workspace', path =>
    path === resumed.draft['capture-path'] ? {text:'# 无标题\n\nMore'} : absent(), owns);
  assert.deepEqual(back.draft, original);
  assert.equal(data.getItem(temporary), null);
  assert.equal(data[key], JSON.stringify(original));
});

test('a temporary capture arriving during original verification keeps priority', async () => {
  const key = captureDraftKey('workspace');
  const data = storage({[key]:JSON.stringify(original)});
  await assert.rejects(resumeCapture('workspace', async () => {
    startTemporaryCapture('workspace', original);
    return {text:'# Meeting\n\nA'};
  }, owns));
  assert.equal(data[key], JSON.stringify(original));
  assert.equal((await resumeCapture('workspace', absent, owns)).temporary, true);
});
