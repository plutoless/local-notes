import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile, writeFile, rename, unlink, mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {ActionRepository} from '../web/actions.js';
import {InitiativeRepository, allRecords, endInitiative, validateActionAssignment, fingerprint, sourceState, moveReferences} from '../web/initiatives.js';
import {storageFixture} from './action-adapter.js';
test('reopening a finished Action checks its persisted Initiative when the write runs', async () => {
  const fixture = await storageFixture();
  try {
    const actions = new ActionRepository(fixture.adapter), initiatives = new InitiativeRepository(fixture.adapter);
    await actions.open(); await initiatives.open();
    const parent = (await initiatives.save({title: 'Original', status: 'active', goal: '', progress: ''})).record;
    const finished = [];
    for (const status of ['completed', 'canceled']) {
      finished.push((await actions.save({description: 'Archived', status, initiativeId: parent.entityId})).record);
    }
    const save = (previous, changes) => actions.save({...previous, ...changes}, previous, null, false,
      (record, base) => validateActionAssignment(initiatives, record, base));

    let release;
    const gate = new Promise(resolve => { release = resolve; });
    actions.serialize(() => gate);
    const queued = save(finished[0], {status: 'todo'});
    try {
      // The Ended revision is durable while the Action is queued; its index still says Active.
      fixture.fail((cmd, args) => cmd === 'actionWrite' && args.path.startsWith('initiatives/'), 2);
      await assert.rejects(initiatives.save({...parent, status: 'ended'}, parent), /recovery pending/);
      assert.equal((await initiatives.query({entityId: parent.entityId})).actions[0].status, 'active');
    } finally { release(); }
    await assert.rejects(queued, /ended Initiative/);
    for (const previous of finished) {
      for (const status of ['todo', 'in-progress', 'waiting']) {
        await assert.rejects(save(previous, {status}), /ended Initiative/);
      }
      assert.deepEqual(await actions.history(previous.entityId), [previous]);
    }

    const ended = (await initiatives.query({entityId: parent.entityId})).actions[0];
    const corrected = (await save(finished[0], {description: 'Corrected history'})).record;
    assert.equal(corrected.initiativeId, parent.entityId);
    assert.equal(corrected.status, 'completed');
    const independent = (await save(finished[1], {status: 'waiting', initiativeId: null})).record;
    assert.equal(independent.initiativeId, null);
    await initiatives.save({...ended, status: 'active'}, ended);
    const reopened = (await save(corrected, {status: 'in-progress'})).record;
    assert.equal(reopened.initiativeId, parent.entityId);
    assert.equal(reopened.status, 'in-progress');
  } finally { await fixture.close(); }
});
test('initiative assignments, multiple links, explicit ending and index/restart recovery', async () => {
  const fixture = await storageFixture();
  try {
    const actions = new ActionRepository(fixture.adapter), initiatives = new InitiativeRepository(fixture.adapter);
    await actions.open(); await initiatives.open();
    const original = await readFile(join(fixture.root, 'reference.md'), 'utf8');
    const source = {path: 'reference.md', quote: 'Run the sample command', fingerprint: fingerprint(original), role: 'reference'};
    let a = (await initiatives.save({title: 'First', goal: 'A goal', progress: 'User maintained', status: 'active', sources: [source]})).record;
    a = (await initiatives.save({...a, title: 'Updated initiative'}, a)).record;
    assert.equal((await initiatives.query({search: 'Updated'})).actions[0].entityId, a.entityId);
    assert.equal((await initiatives.query({search: 'First'})).actions.length, 0);
    const b = (await initiatives.save({title: 'Second', goal: '', progress: '', status: 'later', sources: [{...source, role: 'working-note'}]})).record;
    let action = (await actions.save({description: 'Independent'})).record;
    action = (await actions.save({...action, initiativeId: a.entityId}, action)).record;
    assert.equal((await allRecords(actions)).length, 1);
    await assert.rejects(endInitiative(initiatives, actions, a, {}), /every unfinished/);
    assert.equal((await allRecords(initiatives)).find(i => i.entityId === a.entityId).status, 'active');
    await assert.rejects(endInitiative(initiatives, actions, a, {[action.entityId]: {revision: action.revision, kind: 'move', target: a.entityId}}), /destination/);
    a = (await endInitiative(initiatives, actions, a, {[action.entityId]: {revision: action.revision, kind: 'move', target: b.entityId}})).record;
    action = (await allRecords(actions))[0]; assert.equal(action.initiativeId, b.entityId);
    a = (await initiatives.save({...a, status: 'active'}, a)).record;
    action = (await actions.save({...action, initiativeId: a.entityId}, action)).record;
    a = (await endInitiative(initiatives, actions, a, {[action.entityId]: {revision: action.revision, kind: 'independent'}})).record;
    assert.equal((await allRecords(actions))[0].initiativeId, null);
    for (const kind of ['completed', 'canceled']) {
      a = (await initiatives.save({...a, status: 'active'}, a)).record;
      action = (await actions.save({...action, initiativeId: a.entityId, status: 'todo'}, (await allRecords(actions))[0])).record;
      a = (await endInitiative(initiatives, actions, a, {[action.entityId]: {revision: action.revision, kind}})).record;
      assert.equal((await allRecords(actions))[0].status, kind);
    }
    await fixture.removeIndex();
    assert.equal((await allRecords(initiatives)).length, 2);
    const reopened = new InitiativeRepository(fixture.adapter); assert.deepEqual((await reopened.open()).warnings, []);
    assert.equal((await allRecords(reopened)).find(i => i.entityId === a.entityId).progress, 'User maintained');
    await rename(join(fixture.root, 'reference.md'), join(fixture.root, 'moved.md'));
    fixture.fail((cmd, args) => cmd === 'actionWrite' && args.path.startsWith('initiatives/'), 2);
    await assert.rejects(moveReferences([actions, initiatives], 'reference.md', 'moved.md'), /recovery pending/);
    await moveReferences([actions, initiatives], 'reference.md', 'moved.md');
    await initiatives.open();
    assert.ok((await allRecords(initiatives)).every(i => i.sources[0].path === 'moved.md'));
    assert.equal(await readFile(join(fixture.root, 'moved.md'), 'utf8'), original);
  } finally { await fixture.close(); }
});
test('source state preserves changed, missing and ambiguous references; only unique fingerprint recovers moves', async () => {
  const text = '# Reference\n\nEvidence', source = {path: 'old.md', quote: 'Evidence', fingerprint: fingerprint(text)};
  const missing = async () => { throw Object.assign(Error('Missing note'), {code: 'ENOENT'}); };
  assert.equal((await sourceState(source, async () => ({text}), async () => [])).state, 'available');
  assert.equal((await sourceState(source, async () => ({text: 'Changed'}), async () => [])).state, 'changed');
  assert.equal((await sourceState(source, missing, async () => [])).state, 'unavailable');
  assert.equal((await sourceState(source, path => path === 'new.md' ? {text} : missing(), async () => [{path: 'new.md', text}])).path, 'new.md');
  assert.equal((await sourceState(source, path => path === 'old.md' ? missing() : {text}, async () => [{path: 'a.md', text}, {path: 'b.md', text}])).state, 'ambiguous');
});
test('an unreadable indexed source stays at its original path when reads resume', async () => {
  const text = '# Original', source = {path: 'original.md', quote: 'Original', fingerprint: fingerprint(text)};
  const notes = [{path: source.path, fingerprint: source.fingerprint}];
  const inventory = async () => notes;
  const unavailable = async () => { throw Error('Read temporarily unavailable'); };
  assert.deepEqual(await sourceState(source, unavailable, inventory), {state: 'unavailable', path: null});
  // A copy is still not a move if the original has a different cached fingerprint.
  notes[0].fingerprint = fingerprint('Older contents');
  notes.push({path: 'copy.md', fingerprint: source.fingerprint});
  const readCopy = path => path === 'copy.md' ? {text} : unavailable();
  assert.deepEqual(await sourceState(source, readCopy, inventory), {state: 'unavailable', path: null});
  assert.deepEqual(await sourceState(source, async () => ({text}), inventory), {state: 'available', path: 'original.md'});
});
test('a matching inventory fingerprint cannot repair a source with stale or unreadable destination content', async () => {
  const text = 'Original evidence', source = {path: 'old.md', quote: 'evidence', fingerprint: fingerprint(text)};
  const inventory = async () => [{path: 'new.md', fingerprint: source.fingerprint}];
  const files = new Map();
  const read = async path => {
    if (path === source.path) throw Object.assign(Error('Missing note'), {code: 'ENOENT'});
    if (!files.has(path)) throw Error('Unreadable note');
    return {text: files.get(path)};
  };
  assert.deepEqual(await sourceState(source, read, inventory), {state: 'unavailable', path: null});
  files.set('new.md', 'Different evidence');
  assert.deepEqual(await sourceState(source, read, inventory), {state: 'unavailable', path: null});
  files.set('new.md', text);
  assert.deepEqual(await sourceState({...source, quote: 'missing quote'}, read, inventory), {state: 'unavailable', path: null});
  assert.deepEqual(await sourceState(source, read, inventory), {state: 'moved', path: 'new.md'});
});
test('a readable copy cannot replace an unreadable original omitted from the index', async () => {
  const text = 'Saved evidence', source = {path: 'old.md', quote: 'evidence', fingerprint: fingerprint(text)};
  const read = async path => {
    if (path === 'old.md') throw Error('Note exceeds the size limit');
    return {text};
  };
  const inventory = async () => [{path: 'copy.md', fingerprint: source.fingerprint}];
  assert.deepEqual(await sourceState(source, read, inventory), {state: 'unavailable', path: null});
});
test('a source restored during move lookup takes precedence over the matching copy', async () => {
  const text = 'Saved evidence', source = {path: 'old.md', quote: 'evidence', fingerprint: fingerprint(text)};
  let restored = false;
  const inventory = async () => {
    return [{path: 'copy.md', fingerprint: source.fingerprint}];
  };
  const read = async path => {
    if (path === 'old.md' && !restored) throw Object.assign(Error('Missing note'), {code: 'ENOENT'});
    if (path === 'copy.md') restored = true;
    return {text};
  };
  assert.deepEqual(await sourceState(source, read, inventory), {state: 'available', path: 'old.md'});
});
test('a same-size copy with a stale fingerprint keeps a move ambiguous', async () => {
  const text = 'Saved note', source = {path: 'old.md', quote: 'note', fingerprint: fingerprint(text)};
  const read = async path => {
    if (path === 'old.md') throw Object.assign(Error('Missing note'), {code: 'ENOENT'});
    return {text};
  };
  const inventory = async () => [
    {path: 'moved.md', size: 10, fingerprint: source.fingerprint},
    {path: 'copy.md', size: 10, fingerprint: fingerprint('Other note')}
  ];
  assert.deepEqual(await sourceState(source, read, inventory), {state: 'ambiguous', path: null});
});
test('move recovery checks live contents when the index misses a replacement or a BOM-prefixed copy', async () => {
  const text = 'Saved note', source = {path: 'old.md', quote: 'note', fingerprint: fingerprint(text)};
  const notes = [{path: 'replacement.md', size: 10, fingerprint: fingerprint('Other note')}];
  const read = async path => {
    if (path === source.path) throw Object.assign(Error('Missing note'), {code: 'ENOENT'});
    return {text};
  };
  assert.deepEqual(await sourceState(source, read, async () => notes), {state: 'moved', path: 'replacement.md'});
  notes[0].fingerprint = source.fingerprint;
  notes.push({path: 'bom.md', size: 13, fingerprint: fingerprint('Other note')});
  assert.deepEqual(await sourceState(source, read, async () => notes), {state: 'ambiguous', path: null});
});
test('an incomplete inventory preserves known ambiguity and cannot establish a unique move', async () => {
  const text = 'Saved evidence', source = {path: 'old.md', quote: 'evidence', fingerprint: fingerprint(text)};
  const read = async path => {
    if (path === source.path) throw Object.assign(Error('Missing note'), {code: 'ENOENT'});
    return {text};
  };
  const notes = [{path: 'copy.md', fingerprint: source.fingerprint}];
  const inventory = async () => ({notes, complete: false});
  assert.deepEqual(await sourceState(source, read, inventory), {state: 'unavailable', path: null});
  notes.push({path: 'another.md', fingerprint: source.fingerprint});
  assert.deepEqual(await sourceState(source, read, inventory), {state: 'ambiguous', path: null});
});
test('initiative revision survives interrupted current write and index removal', async () => {
  const fixture = await storageFixture();
  try {
    const repo = new InitiativeRepository(fixture.adapter); await repo.open();
    fixture.fail((cmd, args) => cmd === 'actionWrite' && args.path.startsWith('initiatives/'));
    const result = await repo.save({title: 'Recover me', goal: '', progress: 'Private edit', status: 'active'});
    assert.equal(result.recovered, true);
    await fixture.removeIndex(); assert.equal((await allRecords(repo))[0].title, 'Recover me');
    assert.equal((await repo.history(result.record.entityId)).length, 1);
  } finally { await fixture.close(); }
});
test('ending preserves independently committed actions across a later failure, restart and retry', async () => {
  const fixture = await storageFixture();
  try {
    const actions = new ActionRepository(fixture.adapter), initiatives = new InitiativeRepository(fixture.adapter);
    await actions.open(); await initiatives.open();
    const initiative = (await initiatives.save({title:'Partial ending',status:'active',goal:'',progress:'Keep progress',sources:[]})).record;
    const first = (await actions.save({description:'First',initiativeId:initiative.entityId})).record;
    const second = (await actions.save({description:'Second',initiativeId:initiative.entityId})).record;
    // Fail a revision write only after one action has really committed; ordering is supplied by the real index.
    const ordered = (await allRecords(actions)).filter(item=>item.initiativeId===initiative.entityId);
    const survivor = ordered[0], failing = ordered[1];
    fixture.fail((cmd,args)=>cmd==='actionWrite' && args.path.startsWith(`revisions/${failing.entityId}/`));
    const choices = {[first.entityId]:{kind:'completed', revision:first.revision},[second.entityId]:{kind:'independent', revision:second.revision}};
    await assert.rejects(endInitiative(initiatives,actions,initiative,choices), /Not saved/);
    const history = await actions.history(survivor.entityId);
    assert.equal(history.length,2);
    const committedRevision = (await allRecords(actions)).find(item=>item.entityId===survivor.entityId).revision;
    await fixture.removeIndex();
    const reopenedActions = new ActionRepository(fixture.adapter), reopenedInitiatives = new InitiativeRepository(fixture.adapter);
    await reopenedActions.open(); await reopenedInitiatives.open();
    assert.equal((await allRecords(reopenedInitiatives))[0].status,'active');
    assert.equal((await allRecords(reopenedActions)).find(item=>item.entityId===survivor.entityId).revision,committedRevision);
    await endInitiative(reopenedInitiatives,reopenedActions,initiative,choices);
    assert.equal((await allRecords(reopenedInitiatives))[0].status,'ended');
    assert.equal((await reopenedActions.history(survivor.entityId)).length,2,'Retry must not revise an already handled action');
    assert.equal((await allRecords(reopenedInitiatives))[0].progress,'Keep progress');
  } finally { await fixture.close(); }
});
test('ending never applies a reviewed choice to a newer Action revision', async () => {
  const fixture = await storageFixture();
  try {
    const initiatives = new InitiativeRepository(fixture.adapter);
    const actions = new ActionRepository(fixture.adapter), peer = new ActionRepository(fixture.adapter);
    await initiatives.open(); await actions.open();
    const initiative = (await initiatives.save({title: 'Orders', status: 'active', goal: '', progress: ''})).record;
    const original = (await actions.save({description: 'Obsolete task', initiativeId: initiative.entityId})).record;
    const cancel = {[original.entityId]: {kind: 'canceled', revision: original.revision}};
    await peer.open();
    const updated = (await peer.save({...original, description: 'Process new order', status: 'in-progress'}, original)).record;
    const result = await endInitiative(initiatives, actions, initiative, cancel).catch(error => error);
    await peer.open(); await initiatives.open();
    assert.deepEqual((await allRecords(peer))[0], updated);
    assert.equal((await peer.history(original.entityId)).length, 2);
    assert.equal((await allRecords(initiatives))[0].status, 'active');
    assert.match(result.message, /Actions changed/);
  } finally { await fixture.close(); }
});
test('ending checks each parent at write time and rechecks membership after the last commit', async () => {
  const fixture = await storageFixture();
  try {
    const initiatives = new InitiativeRepository(fixture.adapter), actions = new ActionRepository(fixture.adapter);
    await initiatives.open(); await actions.open();
    const initiative = (await initiatives.save({title: 'Delivery', status: 'active', goal: '', progress: ''})).record;
    const initiativeId = initiative.entityId;
    for (const description of ['First', 'Second']) await actions.save({description, initiativeId});
    const [first, second] = await allRecords(actions, {initiativeId});
    const cancel = action => ({kind: 'canceled', revision: action.revision});
    const choices = {[first.entityId]: cancel(first), [second.entityId]: cancel(second)};
    let pending;
    // Queue a change after preflight but ahead of the next independent commit.
    await assert.rejects(endInitiative(initiatives, actions, initiative, choices, initiative, () => {
      pending = actions.save({...second, status: 'waiting'}, second);
    }), /Actions changed/);
    const updated = (await pending).record;
    assert.deepEqual((await actions.query({entityId: second.entityId})).actions, [updated]);
    choices[second.entityId] = cancel(updated);
    await assert.rejects(endInitiative(initiatives, actions, initiative, choices, initiative, () => {
      pending = actions.save({description: 'Late arrival', initiativeId});
    }), /Actions changed/);
    const added = (await pending).record;
    assert.equal((await allRecords(initiatives))[0].status, 'active');
    await endInitiative(initiatives, actions, initiative, {[added.entityId]: cancel(added)});
    assert.equal((await allRecords(initiatives))[0].status, 'ended');
    assert.equal((await actions.history(first.entityId)).length, 2);
  } finally { await fixture.close(); }
});
test('a peer commit at the immutable write boundary supersedes an ending choice', async t => {
  for (const pending of [false, true]) await t.test(pending ? 'revision ahead of current and index' : 'fully saved peer', async () => {
    const fixture = await storageFixture(), connection = fixture.connect();
    try {
      const initiatives = new InitiativeRepository(fixture.adapter), peer = new ActionRepository(connection.adapter);
      await initiatives.open(); await peer.open();
      const initiative = (await initiatives.save({title: 'Orders', status: 'active', goal: '', progress: ''})).record;
      const original = (await peer.save({description: 'Obsolete task', initiativeId: initiative.entityId})).record;
      let updated;
      const actions = new ActionRepository(async (cmd, args) => {
        if (!updated && cmd === 'actionWrite' && args.path.startsWith(`revisions/${original.entityId}/`)) {
          if (pending) connection.fail((command, request) => command === 'actionWrite' && request.path.startsWith('actions/'), 2);
          const save = peer.save({...original, status: 'in-progress', description: 'Process new order'}, original);
          if (pending) {
            await assert.rejects(save, error => {
              updated = error.record;
              return error.revisionSaved;
            });
            assert.deepEqual((await peer.query({entityId: original.entityId})).actions, [original]);
          } else updated = (await save).record;
        }
        return fixture.adapter(cmd, args);
      });
      await actions.open();
      const cancel = {[original.entityId]: {kind: 'canceled', revision: original.revision}};
      const result = await endInitiative(initiatives, actions, initiative, cancel).catch(error => error);
      assert.equal((await actions.history(original.entityId)).length, 2, 'No competing cancellation revision');
      assert.deepEqual((await actions.query({entityId: original.entityId})).actions, [updated]);
      assert.match(result.message, /Actions changed/);
      assert.equal((await allRecords(initiatives))[0].status, 'active');
      await endInitiative(initiatives, actions, initiative, {[original.entityId]: {kind: 'independent', revision: updated.revision}});
      assert.equal((await allRecords(initiatives))[0].status, 'ended');
      assert.equal((await allRecords(actions))[0].status, 'in-progress');
    } finally { await connection.close(); await fixture.close(); }
  });
});
function guardedWrite(original, record) {
  return {workspaceId: original.workspaceId, entityType: 'action', expectedRevision: original.revision,
    path: `revisions/${record.entityId}/${record.revision}.json`, text: JSON.stringify(record)};
}

test('two guarded local revision writes have one winner and an exact retry is idempotent', async () => {
  const fixture = await storageFixture(), peer = fixture.connect();
  try {
    const actions = new ActionRepository(fixture.adapter);
    await actions.open();
    const original = (await actions.save({description: 'Reviewed'})).record;
    const writes = ['completed', 'canceled'].map(status =>
      guardedWrite(original, actions.prepare({...original, status}, original)));
    const outcomes = await Promise.all([fixture.adapter('actionWrite', writes[0]), peer.adapter('actionWrite', writes[1])]);
    assert.equal(outcomes.filter(result => result.stale).length, 1);
    const winner = writes[outcomes.findIndex(result => !result.stale)];
    assert.deepEqual(await peer.adapter('actionWrite', winner), {});
    await assert.rejects(peer.adapter('actionWrite', {...winner, text: winner.text + ' '}), /Immutable revision/);
    await actions.open();
    assert.deepEqual(await allRecords(actions), [JSON.parse(winner.text)]);
    assert.equal((await actions.history(original.entityId)).length, 2);
  } finally { await peer.close(); await fixture.close(); }
});
test('unreadable revision history cannot authorize an ending write', async () => {
  const fixture = await storageFixture();
  try {
    const actions = new ActionRepository(fixture.adapter);
    await actions.open();
    const original = (await actions.save({description: 'Keep this work'})).record;
    const next = actions.prepare({...original, status: 'completed'}, original);
    const directory = `revisions/${original.entityId}`;
    await writeFile(join(fixture.root, 'LocalNotesData', directory, 'unreadable.json'), '{');
    const result = await fixture.adapter('actionWrite', guardedWrite(original, next));
    assert.equal(result.stale, true);
    assert.deepEqual(await actions.history(original.entityId), [original]);
  } finally { await fixture.close(); }
});
test('guarded ending accepts identical revision copies but rejects incompatible copies', async () => {
  const fixture = await storageFixture();
  try {
    const actions = new ActionRepository(fixture.adapter);
    await actions.open();
    const original = (await actions.save({description: 'Reviewed'})).record;
    const directory = `revisions/${original.entityId}`;
    const copy = join(fixture.root, 'LocalNotesData', directory, 'peer-copy.json');
    const next = actions.prepare({...original, status: 'completed'}, original);
    const request = guardedWrite(original, next);
    await writeFile(copy, JSON.stringify({...original, description: 'Incompatible work'}));
    assert.equal((await fixture.adapter('actionWrite', request)).stale, true);
    await writeFile(copy, JSON.stringify(original));
    assert.deepEqual(await fixture.adapter('actionWrite', request), {});
    await actions.open();
    assert.deepEqual(await allRecords(actions), [next]);
  } finally { await fixture.close(); }
});
test('current conflict tips determine Initiative membership when the placeholder has an old assignment', async () => {
  const fixture = await storageFixture();
  try {
    const actions = new ActionRepository(fixture.adapter), initiatives = new InitiativeRepository(fixture.adapter);
    await actions.open(); await initiatives.open();
    const initiative = (await initiatives.save({title: 'Orders', goal: '', progress: '', status: 'active'})).record;
    const old = (await initiatives.save({title: 'Previous', goal: '', progress: '', status: 'active'})).record;
    const base = actions.prepare({description: 'Moved away', initiativeId: old.entityId});
    base.revision = '00000000-0000-4000-8000-000000000000';
    const branches = ['First', 'Second'].map(description =>
      actions.prepare({description, initiativeId: initiative.entityId}, base));
    for (const record of [base, ...branches]) await fixture.adapter('actionWrite', {
      workspaceId: record.workspaceId, path: `revisions/${record.entityId}/${record.revision}.json`, text: JSON.stringify(record)
    });
    await assert.rejects(endInitiative(initiatives, actions, initiative, {}), /conflict/);
    assert.equal((await initiatives.query({entityId: initiative.entityId})).actions[0].status, 'active');
    await endInitiative(initiatives, actions, old, {});
    assert.equal((await initiatives.query({entityId: old.entityId})).actions[0].status, 'ended');
    assert.equal((await actions.history(base.entityId)).length, 3);
  } finally { await fixture.close(); }
});
test('a new cycle beside the reviewed revision blocks a guarded write', async () => {
  const fixture = await storageFixture();
  try {
    const actions = new ActionRepository(fixture.adapter);
    await actions.open();
    const base = (await actions.save({description: 'Reviewed'})).record;
    const request = record => ({workspaceId: base.workspaceId,
      path: `revisions/${base.entityId}/${record.revision}.json`, text: JSON.stringify(record)});
    const a = actions.prepare(base, base), b = actions.prepare(base, a);
    a.parents = [b.revision];
    for (const record of [a, b]) await fixture.adapter('actionWrite', request(record));
    const next = actions.prepare({...base, status: 'canceled'}, base);
    const result = await fixture.adapter('actionWrite', guardedWrite(base, next));
    assert.equal(result.stale, true);
    assert.equal((await actions.history(base.entityId)).length, 3);
  } finally { await fixture.close(); }
});
test('the current file must agree with the reviewed immutable revision', async () => {
  const fixture = await storageFixture();
  try {
    const actions = new ActionRepository(fixture.adapter);
    await actions.open();
    const original = (await actions.save({description: 'Reviewed'})).record;
    const next = actions.prepare({...original, status: 'canceled'}, original);
    const path = join(fixture.root, 'LocalNotesData', 'actions', original.entityId + '.json');
    const edited = {...original, description: 'Contradictory edit'};
    await writeFile(path, JSON.stringify(edited));
    assert.equal((await fixture.adapter('actionWrite', guardedWrite(original, next))).stale, true);
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), edited);
    assert.deepEqual(await actions.history(original.entityId), [original]);
  } finally { await fixture.close(); }
});
test('a rejected write still requests review if its follow-up recovery fails', async () => {
  const fixture = await storageFixture();
  try {
    const initiatives = new InitiativeRepository(fixture.adapter);
    await initiatives.open();
    const initiative = (await initiatives.save({title: 'Order', goal: '', progress: '', status: 'active'})).record;
    const actions = new ActionRepository(async (cmd, args) => {
      if (cmd === 'actionWrite' && args.expectedRevision) {
        fixture.fail(command => command === 'actionFiles');
        return {stale: true};
      }
      return fixture.adapter(cmd, args);
    });
    await actions.open();
    const task = (await actions.save({description: 'Keep', initiativeId: initiative.entityId})).record;
    const choices = {[task.entityId]: {kind: 'canceled', revision: task.revision}};
    await assert.rejects(endInitiative(initiatives, actions, initiative, choices), error => error.actionId === task.entityId);
    assert.deepEqual(await actions.history(task.entityId), [task]);
    assert.equal((await allRecords(initiatives))[0].status, 'active');
  } finally { await fixture.close(); }
});
for (const location of ['conflict', 'renamed', 'nested current', 'nested revision']) test(`an incoming ${location} copy cannot be overtaken by a guarded write`, async () => {
  const fixture = await storageFixture();
  try {
    const actions = new ActionRepository(fixture.adapter);
    await actions.open();
    const original = (await actions.save({description: 'Reviewed'})).record;
    const incoming = actions.prepare({...original, description: 'Peer edit'}, original);
    const root = join(fixture.root, 'LocalNotesData');
    const collection = location === 'nested revision' ? join('revisions', original.entityId) : 'actions';
    const directory = join(root, collection, location.startsWith('nested') ? 'incoming' : '');
    await mkdir(directory, {recursive: true});
    const path = join(directory, location === 'conflict' ? original.entityId + '.sync-conflict-peer.json' : 'renamed-copy.json');
    await writeFile(path, JSON.stringify(incoming));
    const next = actions.prepare({...original, status: 'canceled'}, original);
    assert.equal((await fixture.adapter('actionWrite', guardedWrite(original, next))).stale, true);
    await actions.open();
    assert.deepEqual(await allRecords(actions), [incoming]);
    assert.equal(new Set((await actions.history(original.entityId)).map(record => record.revision)).size, 2);
    const reviewed = actions.prepare({...incoming, status: 'completed'}, incoming);
    assert.deepEqual(await fixture.adapter('actionWrite', guardedWrite(incoming, reviewed)), {});
  } finally { await fixture.close(); }
});

test('contradictory current and immutable copies cannot hide an unfinished Action', async () => {
  const fixture = await storageFixture();
  try {
    const initiatives = new InitiativeRepository(fixture.adapter);
    await initiatives.open();
    const initiative = (await initiatives.save({title: 'Orders', goal: '', progress: '', status: 'active'})).record;
    const actions = new ActionRepository(fixture.adapter);
    await actions.open();
    const task = (await actions.save({description: 'Reviewed', initiativeId: initiative.entityId})).record;
    await writeFile(join(fixture.root, 'LocalNotesData', 'actions', task.entityId + '.json'), JSON.stringify({...task, status: 'completed'}));
    for (const reverse of [false, true]) {
      const reader = new ActionRepository(async (cmd, args) => {
        const result = await fixture.adapter(cmd, args);
        if (cmd === 'actionFiles') {
          // Incremental recovery enumerates stamps even when no files changed.
          const entries = Object.entries(result.stamps).sort(([a], [b]) => a.localeCompare(b));
          result.stamps = Object.fromEntries(reverse ? entries.reverse() : entries);
        }
        return result;
      });
      await reader.open();
      // Even without a draft choice, the unfinished copy must block ending.
      await assert.rejects(endInitiative(initiatives, reader, initiative, {}), /conflict/);
      assert.equal((await allRecords(initiatives))[0].status, 'active');
    }
  } finally { await fixture.close(); }
});
test('a missing reviewed Action needs review unless a tombstone verifies its removal', async () => {
  const fixture = await storageFixture();
  try {
    const actions = new ActionRepository(fixture.adapter), initiatives = new InitiativeRepository(fixture.adapter);
    await actions.open(); await initiatives.open();
    const initiative = (await initiatives.save({title: 'Orders', goal: '', progress: '', status: 'active'})).record;
    const action = (await actions.save({description: 'Reviewed', initiativeId: initiative.entityId})).record;
    const choices = {[action.entityId]: {kind: 'completed', revision: action.revision}};
    const data = join(fixture.root, 'LocalNotesData');
    const revisionPath = join(data, 'revisions', action.entityId, action.revision + '.json');
    await unlink(join(data, 'actions', action.entityId + '.json'));
    await unlink(revisionPath);
    await assert.rejects(endInitiative(initiatives, actions, initiative, choices), /Actions changed/);
    assert.equal((await allRecords(initiatives))[0].status, 'active');
    await writeFile(revisionPath, JSON.stringify(action));
    await actions.open();
    await actions.remove(action);
    await endInitiative(initiatives, actions, initiative, choices);
    assert.equal((await allRecords(initiatives))[0].status, 'ended');
    assert.equal((await actions.history(action.entityId)).length, 2);
  } finally { await fixture.close(); }
});

test('a delayed peer index rebuild cannot hide reopened work from ending', async () => {
  const fixture = await storageFixture(), connection = fixture.connect();
  try {
    const initiatives = new InitiativeRepository(fixture.adapter), actions = new ActionRepository(fixture.adapter);
    await initiatives.open(); await actions.open();
    const initiative = (await initiatives.save({title: 'Orders', status: 'active', goal: '', progress: ''})).record;
    const task = (await actions.save({description: 'Old task', status: 'canceled', initiativeId: initiative.entityId})).record;
    let reopened;
    const peer = new ActionRepository(async (cmd, args) => {
      if (cmd === 'actionIndex' && args.records) {
        reopened = (await actions.save({...task, description: 'Process new order', status: 'in-progress'}, task)).record;
      }
      return connection.adapter(cmd, args);
    });
    await peer.open();
    assert.deepEqual(await allRecords(actions), [task]);
    await assert.rejects(endInitiative(initiatives, actions, initiative, {}), /Choose how/);
    assert.equal((await allRecords(initiatives))[0].status, 'active');
    assert.equal((await actions.history(task.entityId)).length, 2);
    await endInitiative(initiatives, actions, initiative, {[task.entityId]: {kind: 'independent', revision: reopened.revision}});
    assert.equal((await allRecords(initiatives))[0].status, 'ended');
    assert.deepEqual((await allRecords(actions))[0].parents, [reopened.revision]);
  } finally { await connection.close(); await fixture.close(); }
});

test('a surviving completed ancestor cannot verify removal of the reviewed reopened Action', async () => {
  const fixture = await storageFixture();
  try {
    const initiatives = new InitiativeRepository(fixture.adapter), actions = new ActionRepository(fixture.adapter);
    await initiatives.open(); await actions.open();
    const initiative = (await initiatives.save({title: 'Orders', status: 'active', goal: '', progress: ''})).record;
    const ancestor = (await actions.save({description: 'Old order', status: 'completed', initiativeId: initiative.entityId})).record;
    const task = (await actions.save({...ancestor, description: 'New order', status: 'in-progress'}, ancestor)).record;
    const data = join(fixture.root, 'LocalNotesData');
    await unlink(join(data, 'actions', task.entityId + '.json'));
    const path = join(data, 'revisions', task.entityId, task.revision + '.json');
    await rename(path, path + '.unavailable');
    const pending = {[task.entityId]: {revision: task.revision}};
    await assert.rejects(endInitiative(initiatives, actions, initiative, pending), /Actions changed/);
    await actions.open();
    assert.deepEqual(await allRecords(actions), [ancestor]);
    await assert.rejects(endInitiative(initiatives, actions, initiative, pending), /Actions changed/);
    assert.equal((await allRecords(initiatives))[0].status, 'active');
    await rename(path + '.unavailable', path);
    await assert.rejects(endInitiative(initiatives, actions, initiative, pending), /Choose how/);
    assert.deepEqual(await allRecords(actions), [task]);
    await endInitiative(initiatives, actions, initiative, {[task.entityId]: {kind: 'independent', revision: task.revision}});
    assert.equal((await allRecords(initiatives))[0].status, 'ended');
    assert.deepEqual((await allRecords(actions))[0].parents, [task.revision]);
  } finally { await fixture.close(); }
});
