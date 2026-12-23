import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {CandidateRepository, CandidateReview, Organization} from '../web/organization.js';
import {allRecords} from '../web/initiatives.js';
import {storageFixture} from './action-adapter.js';
import {commitment, unrelated, friday, monday, notes, selected, quoteAdapter, writeQuoteNotes} from './quote-date-fixture.js';

async function openReview(root, storage) {
  const adapter = quoteAdapter(root, storage);
  const candidates = new CandidateRepository(adapter);
  await candidates.open();
  const review = new CandidateReview(adapter, candidates);
  await review.open();
  return {review, candidates, organization: new Organization(adapter, candidates)};
}

async function analyze({organization, candidates}, selection = selected) {
  await organization.preview(selection.map(note => note.path));
  await organization.run();
  const rows = await allRecords(candidates);
  const matches = rows.filter(row => row.description === commitment);
  assert.equal(matches.length, 1, 'Review Friday and Monday on one Candidate');
  assert.deepEqual(rows.map(row => row.description).sort(), [commitment, unrelated].sort());
  assert.deepEqual(rows.find(row => row.description === unrelated).sources.map(s => s.quote), ['周一给海岬发送报价单。']);
  const [candidate] = matches;
  assert.deepEqual(candidate.sources.map(s => [s.path, s.quote, s.suggestedDate]).sort(),
    selected.map(s => [s.path, s.quote, s.date]).sort());
  return candidate;
}

async function assertNotes(root, expected = notes) {
  for (const [path, text] of expected) assert.equal(await readFile(join(root, path), 'utf8'), text);
}

for (const dueDate of [monday.date, null]) {
  test(`one quote Action with both sources after restart and retry (due: ${dueDate ?? 'unset'})`, async t => {
    const fixture = await storageFixture();
    t.after(() => fixture.close());
    await writeQuoteNotes(fixture.root);
    const first = fixture.connect();
    let candidate;
    try {
      const session = await openReview(fixture.root, first.adapter);
      candidate = await analyze(session);
      const repeated = await analyze(session, [monday, friday]);
      assert.deepEqual(repeated, candidate, 'Reanalysis preserves one undecided card and its revision');
      assert.deepEqual(await allRecords(session.review.targets.action), []);
      // Interrupt after the Action write, before the Candidate's receipt is durable.
      first.fail((cmd, args) => cmd === 'actionWrite' && JSON.parse(args.text).review?.state === 'done');
      await assert.rejects(session.review.decide(candidate, 'confirm', {dueDate}), /Not saved/);
      assert.equal((await allRecords(session.review.targets.action)).length, 1);
    } finally { await first.close(); }

    await fixture.removeIndex();
    const reopened = await openReview(fixture.root, fixture.adapter);
    await reopened.review.recover();
    await reopened.review.decide(candidate, 'confirm', {dueDate});
    const again = await analyze(reopened, [monday, friday]);
    assert.equal(again.entityId, candidate.entityId);
    assert.equal(again.review.state, 'done');
    const actions = await allRecords(reopened.review.targets.action);
    assert.equal(actions.length, 1);
    assert.equal(actions[0].description, commitment);
    assert.equal(actions[0].dueDate, dueDate);
    assert.deepEqual(actions[0].sources.map(s => [s.path, s.quote]).sort(), selected.map(s => [s.path, s.quote]).sort());
    assert.equal((await reopened.review.targets.action.history(actions[0].entityId)).length, 1);
    await assertNotes(fixture.root);
  });
}

for (const changed of selected) {
  test(`editing ${changed.path} blocks a stale two-source confirmation and preserves both Notes`, async t => {
    const fixture = await storageFixture();
    t.after(() => fixture.close());
    await writeQuoteNotes(fixture.root);
    const session = await openReview(fixture.root, fixture.adapter);
    const {review, candidates} = session;
    const record = await analyze(session);
    const updated = new Map(notes);
    updated.set(changed.path, changed === monday
      ? notes.get(changed.path) + '更正：报价单暂停发送。'
      : notes.get(changed.path).replace(changed.quote, '报价单暂停发送。'));
    await writeFile(join(fixture.root, changed.path), updated.get(changed.path));
    await assert.rejects(review.decide(record, 'confirm'), {name: 'Error', path: changed.path, message: /Source changed/});
    assert.deepEqual(await allRecords(review.targets.action), []);
    assert.ok((await allRecords(candidates)).every(row => !row.review));
    await assertNotes(fixture.root, updated);
  });
}

test('a revised Note requires fresh review, even when the quoted words still match', async t => {
  const fixture = await storageFixture();
  t.after(() => fixture.close());
  await writeQuoteNotes(fixture.root);
  const session = await openReview(fixture.root, fixture.adapter);
  const stale = await analyze(session);
  const updated = new Map(notes);
  updated.set(friday.path, notes.get(friday.path) + '客户要求抄送财务。');
  await writeFile(join(fixture.root, friday.path), updated.get(friday.path));
  await assert.rejects(session.review.decide(stale, 'confirm'), /Source changed/);
  await session.organization.preview(selected.map(s => s.path));
  await session.organization.run();
  const cards = await allRecords(session.candidates);
  const fresh = cards.find(row => row.description === commitment && row.entityId !== stale.entityId);
  assert.ok(fresh);
  await assert.rejects(session.review.decide(stale, 'confirm'), /Source changed/);
  assert.deepEqual(await allRecords(session.review.targets.action), []);
  await session.review.decide(fresh, 'confirm', {dueDate: friday.date});
  const actions = await allRecords(session.review.targets.action);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].dueDate, friday.date);
  await assertNotes(fixture.root, updated);
});

test('a pending two-source Action rechecks changed evidence after restart before replay', async t => {
  const fixture = await storageFixture();
  t.after(() => fixture.close());
  await writeQuoteNotes(fixture.root);
  const first = fixture.connect();
  let candidate;
  try {
    const session = await openReview(fixture.root, first.adapter);
    const {review, candidates} = session;
    candidate = await analyze(session);
    first.fail((cmd, args) => cmd === 'actionWrite' && args.path.startsWith('revisions/') &&
      JSON.parse(args.text).entityType === 'action');
    await assert.rejects(review.decide(candidate, 'confirm', {dueDate: null}), /Not saved/);
    assert.equal((await allRecords(candidates)).find(row => row.entityId === candidate.entityId).review.state, 'pending');
  } finally { await first.close(); }

  const updated = new Map(notes);
  updated.set(monday.path, notes.get(monday.path).replace(monday.quote, '报价单暂停发送。'));
  await writeFile(join(fixture.root, monday.path), updated.get(monday.path));
  await fixture.removeIndex();
  const {review, candidates} = await openReview(fixture.root, fixture.adapter);
  assert.equal((await review.recover()).get(candidate.entityId)?.path, monday.path);
  assert.deepEqual(await allRecords(review.targets.action), []);
  await assertNotes(fixture.root, updated);

  // The original committed intent can only be replayed against matching evidence.
  await writeFile(join(fixture.root, monday.path), notes.get(monday.path));
  assert.equal((await review.recover()).size, 0);
  await review.decide(candidate, 'confirm', {dueDate: null});
  const actions = await allRecords(review.targets.action);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].dueDate, null);
  assert.deepEqual(actions[0].sources.map(s => [s.path, s.quote]).sort(), selected.map(s => [s.path, s.quote]).sort());
  assert.equal((await allRecords(candidates)).find(row => row.entityId === candidate.entityId).review.state, 'done');
  await assertNotes(fixture.root);
});

for (const retry of [true, false]) {
  test(`interrupted analysis keeps prior dates only for the same preview (retry: ${retry})`, async t => {
    const fixture = await storageFixture();
    t.after(() => fixture.close());
    await writeQuoteNotes(fixture.root);
    const {candidates} = await openReview(fixture.root, fixture.adapter);
    const adapter = quoteAdapter(fixture.root, fixture.adapter);
    let interrupted = false;
    const org = new Organization((cmd, args) => {
      if (cmd === 'aiAnalyze' && JSON.parse(args.messages[1].content).path === monday.path && !interrupted) {
        interrupted = true;
        throw Error('Offline');
      }
      return adapter(cmd, args);
    }, candidates);
    await org.preview([friday.path, monday.path]);
    await assert.rejects(org.run(), /Offline/);
    assert.deepEqual(await allRecords(candidates), []);
    assert.ok(!org.requestPreview().includes(friday.quote));
    if (!retry) await org.preview([monday.path]);
    await org.run();
    const cards = (await allRecords(candidates)).filter(row => row.description === commitment);
    assert.equal(cards.length, 1);
    assert.deepEqual(cards[0].sources.map(s => s.path).sort(), retry ? [friday.path, monday.path].sort() : [monday.path]);
  });
}

async function quoteSession(t, wrap = adapter => adapter) {
  const fixture = await storageFixture();
  t.after(() => fixture.close());
  await writeQuoteNotes(fixture.root);
  const session = await openReview(fixture.root, fixture.adapter);
  const adapter = wrap(quoteAdapter(fixture.root, fixture.adapter));
  async function select(...paths) {
    const org = new Organization(adapter, session.candidates);
    await org.preview(paths);
    await org.run();
    return (await allRecords(session.candidates)).filter(c => c.description.trim() === commitment);
  }
  return {...session, fixture, select};
}

test('a wider review replaces the pending single Note without letting an old click confirm it', async t => {
  const {fixture, select} = await quoteSession(t);
  const [single] = await select(friday.path);
  const cards = await select(friday.path, monday.path);
  assert.equal(cards.length, 1);
  const [both] = cards;
  assert.equal(both.entityId, single.entityId);
  assert.deepEqual(both.parents, [single.revision]);
  assert.deepEqual(both.sources.map(s => s.path).sort(), [friday.path, monday.path].sort());
  await fixture.removeIndex();
  const {review} = await openReview(fixture.root, fixture.adapter);
  await assert.rejects(review.decide(single, 'confirm'), /changed/i);
  assert.deepEqual(await allRecords(review.targets.action), []);
  await review.decide(both, 'confirm');
  await review.decide(both, 'confirm');
  assert.equal((await select(monday.path)).length, 1);
  assert.equal((await select(monday.path, friday.path)).length, 1);
  const actions = await allRecords(review.targets.action);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].dueDate, null);
  assert.equal(actions[0].sources.length, 2);
  await assertNotes(fixture.root);
});

test('padding around the commitment and placement cannot duplicate a confirmed Action in reverse order', async t => {
  const {select, review} = await quoteSession(t, adapter => async (cmd, args) => {
    const result = await adapter(cmd, args);
    if (cmd !== 'aiAnalyze' || JSON.parse(args.messages[1].content).path !== monday.path) return result;
    const data = JSON.parse(result.text);
    data.candidates[0].content = '  ' + commitment + '　';
    data.candidates[0].placement = ' 销售跟进 ';
    return {text: JSON.stringify(data)};
  });
  const [both] = await select(friday.path, monday.path);
  const saved = await review.decide(both, 'confirm', {dueDate: monday.date});
  const repeated = await select(monday.path, friday.path);
  assert.deepEqual(repeated, [saved]);
  await review.decide(repeated[0], 'confirm');
  assert.equal((await allRecords(review.targets.action)).length, 1);
  assert.deepEqual(saved.sources.map(s => s.quote).sort(), selected.map(s => s.quote).sort());
});

test('separately saved single-source cards cannot each confirm after a combined review', async t => {
  const {fixture, select} = await quoteSession(t);
  const [first] = await select(friday.path);
  const singles = await select(monday.path);
  assert.equal(singles.length, 2, 'disjoint selections must not acquire unselected evidence');
  assert.deepEqual(singles.find(r => r.entityId !== first.entityId).sources.map(s => s.path), [monday.path]);
  const combined = (await select(friday.path, monday.path)).find(r => r.sources.length === 2);
  assert.ok(combined);
  await fixture.removeIndex();
  const {review, candidates} = await openReview(fixture.root, fixture.adapter);
  const blocked = new Set();
  for (let offset = 0; ; offset++) {
    const page = await candidates.reviewPage(offset, 1);
    for (const id of page.blocked) blocked.add(id);
    if (!page.hasMore) break;
  }
  assert.deepEqual([...blocked], [singles.find(r => r.entityId !== combined.entityId).entityId]);
  for (const single of singles) await assert.rejects(review.decide(single, 'confirm'), /changed/i);
  await review.decide(combined, 'confirm', {dueDate: monday.date});
  for (const single of singles) await assert.rejects(review.decide(single, 'confirm'), /changed/i);
  assert.equal((await allRecords(review.targets.action)).length, 1);
});

for (const wins of ['review', 'analysis']) {
  test(`concurrent expansion and confirmation at the durable write boundary: ${wins} wins`, async t => {
    const {fixture, select} = await quoteSession(t);
    const [single] = await select(friday.path);
    let beforeWrite;
    const delayed = await openReview(fixture.root, async (cmd, args) => {
      if (beforeWrite && cmd === 'actionWrite' && args.path.startsWith('revisions/') &&
          JSON.parse(args.text).entityId === single.entityId) {
        const run = beforeWrite;
        beforeWrite = null;
        await run();
      }
      return fixture.adapter(cmd, args);
    });
    if (wins === 'review') {
      const peer = await openReview(fixture.root, fixture.adapter);
      beforeWrite = () => peer.review.decide(single, 'confirm');
      await delayed.organization.preview([friday.path, monday.path]);
      await delayed.organization.run();
    } else {
      beforeWrite = () => select(friday.path, monday.path);
      await assert.rejects(delayed.review.decide(single, 'confirm'), /changed/i);
    }
    assert.equal(beforeWrite, null);
    const {review, candidates} = await openReview(fixture.root, fixture.adapter);
    const cards = (await allRecords(candidates)).filter(r => r.description === commitment);
    assert.equal(candidates.conflicts.size, 0);
    assert.equal(cards.length, 1);
    assert.equal(cards[0].sources.length, wins === 'review' ? 1 : 2);
    assert.equal((await allRecords(review.targets.action)).length, wins === 'review' ? 1 : 0);
    await review.decide(cards[0], 'confirm');
    assert.equal((await allRecords(review.targets.action)).length, 1);
    assert.deepEqual(await select(monday.path, friday.path), (await allRecords(candidates)).filter(r => r.description === commitment));
  });
}

for (const [label, options, expected] of [
  ['implicit', {}, null],
  ['cleared', {dueDate: null}, null],
  ['edited', {dueDate: '2026-12-30'}, '2026-12-30'],
  ['explicit Friday', {dueDate: friday.date}, friday.date]
]) {
  test(`deferred quote expands before restart and confirms only the reviewed pair (${label})`, async t => {
    const {fixture, select, review} = await quoteSession(t);
    const [single] = await select(friday.path);
    const description = '给星河发送复核后的报价单';
    const deferred = await review.decide(single, 'later', {...options, description});
    const cards = await select(friday.path, monday.path);
    assert.equal(cards.length, 1);
    const [both] = cards;
    assert.equal(both.entityId, deferred.entityId);
    assert.deepEqual(both.parents, [deferred.revision]);
    assert.equal(both.review.decision, 'later');
    assert.equal(both.review.state, 'done');
    assert.equal(both.review.target, null);
    assert.equal(both.review.suggestion, description);
    assert.equal(both.review.deferredDueDate, expected ?? '');
    assert.deepEqual(both.sources.map(s => s.quote).sort(), selected.map(s => s.quote).sort());
    assert.deepEqual(both.review.sourceFingerprints, both.sources.map(({path, quote, fingerprint}) => ({path, quote, fingerprint})));
    await fixture.removeIndex();
    const reopened = await openReview(fixture.root, fixture.adapter);
    const current = await analyze(reopened, [monday, friday]);
    assert.deepEqual(current, both);
    assert.ok((await reopened.candidates.history(current.entityId)).some(r => r.revision === deferred.revision));
    await assert.rejects(reopened.review.decide(deferred, 'confirm'), /changed/i);
    assert.deepEqual(await allRecords(reopened.review.targets.action), []);
    const confirmed = await reopened.review.decide(current, 'confirm');
    await reopened.review.decide(current, 'confirm');
    await assert.rejects(reopened.review.decide(deferred, 'confirm'), /changed/i);
    const actions = await allRecords(reopened.review.targets.action);
    assert.equal(actions.length, 1);
    assert.equal(actions[0].description, description);
    assert.equal(actions[0].dueDate, expected);
    assert.deepEqual(actions[0].sources.map(s => s.path).sort(), selected.map(s => s.path).sort());
    assert.deepEqual(await select(friday.path, monday.path), [confirmed]);
    await assertNotes(fixture.root);
  });
}
