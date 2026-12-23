import test from 'node:test';
import assert from 'node:assert/strict';
import {ActionRepository, dailyPlan, leaveUnplanned, planNeighbors, planPage, planToday, previousDay} from '../web/actions.js';
import {storageFixture} from './action-adapter.js';
import {profiles, snapshot, deliver, reopen} from './workspace-exchange.js';

const day = '2028-03-01';
const groups = ['today', 'toPlan', 'yesterday', 'earlier'];
const firstPages = repo => Promise.all(groups.map(group => planPage(repo, group, {day})));

test('cached first pages observe delivered decisions before display, including a renamed To Plan entry', async t => {
  const [a, b] = await profiles(t);
  const original = await reopen(a, async repo => {
    const base = (await repo.save({description:'Old selection', focusPosition:0})).record;
    return (await repo.save({...base, description:'Renamed'}, base)).record;
  });
  assert.equal(original.plannedDate, null);
  await deliver(await snapshot(a), b);
  await reopen(b, async repo => assert.deepEqual((await planPage(repo, 'toPlan')).actions, [original]));
  const handled = await reopen(a, async repo => (await leaveUnplanned(repo, original)).record);
  await deliver(await snapshot(a), b);
  const repo = new ActionRepository(b.adapter);
  await repo.open({cached:true});
  assert.deepEqual((await firstPages(repo)).flatMap(page => page.actions), []);
  assert.deepEqual((await repo.query({entityId:original.entityId})).actions, [handled]);
  assert.equal((await repo.history(original.entityId)).length, 3);
});

test('a cached append reads the synchronized tail for this day even before opening Today', async t => {
  const [a, b] = await profiles(t);
  const unplanned = await reopen(a, async repo => (await repo.save({description:'Third'})).record);
  await deliver(await snapshot(a), b);
  await reopen(b, async repo => assert.deepEqual((await dailyPlan(repo, day)).today, []));
  await reopen(a, async repo => {
    for (const n of [1, 2]) await repo.save({description:String(n), focusPosition:n, plannedDate:day});
    await repo.save({description:'Older', focusPosition:300, plannedDate:'2028-02-27'});
    await repo.save({description:'Undated legacy', focusPosition:500});
  });
  await deliver(await snapshot(a), b);
  const repo = new ActionRepository(b.adapter);
  await repo.open({cached:true});
  const start = b.calls.length;
  const selected = (await planToday(repo, unplanned, day)).record;
  assert.equal(selected.focusPosition, 3);
  const reads = b.calls.slice(start).filter(call => call.cmd === 'actionQuery' && call.focus);
  assert.deepEqual(reads.map(({planGroup, limit, lastFocus}) => [planGroup, limit, lastFocus]), [['today', 1, true]]);
  await reopen(b, async fresh => assert.deepEqual((await planPage(fresh, 'today', {day})).actions.map(row => row.focusPosition), [1,2,3]));
});

test('an old cached index reports a newly delivered fork once while hiding it from every plan group', async t => {
  const [a, b] = await profiles(t);
  const base = await reopen(a, async repo => (await repo.save({description:'Base', focusPosition:1})).record);
  await deliver(await snapshot(a), b);
  await reopen(b, async repo => {
    const local = repo.prepare({...base, description:'Older client'}, base);
    delete local.plannedDate;
    for (const path of [`actions/${base.entityId}.json`, `revisions/${base.entityId}/${local.revision}.json`]) {
      await repo.request('actionWrite', {path, text:JSON.stringify(local)});
    }
    await repo.request('actionIndex', {record:local});
  });
  await reopen(a, repo => planToday(repo, base, day));
  await deliver(await snapshot(a), b);
  const notices = [];
  const repo = new ActionRepository(b.adapter, {onPlanWarnings:warnings => notices.push(...warnings)});
  await repo.open({cached:true});
  assert.deepEqual((await firstPages(repo)).flatMap(page => page.actions), []);
  assert.equal(notices.length, 1);
  assert.match(notices[0], new RegExp(base.entityId));
  assert.equal(repo.conflicts.get(base.entityId).tips.length, 2);
  await firstPages(repo);
  assert.deepEqual((await repo.refreshCachedWorkspace()).warnings, []);
  assert.equal(notices.length, 1);
  const standalone = new ActionRepository(b.adapter);
  await standalone.open({cached:true});
  assert.deepEqual((await dailyPlan(standalone, day)).today, []);
  assert.deepEqual((await standalone.refreshCachedWorkspace()).warnings, notices);
  assert.deepEqual((await standalone.refreshCachedWorkspace()).warnings, []);
});

test('SQLite bounds each daily group and pages both directions across tied ranks', async t => {
  const fixture = await storageFixture();
  t.after(() => fixture.close());
  const repo = new ActionRepository(fixture.adapter);
  await repo.open();
  assert.equal(previousDay(day), '2028-02-29');
  const create = (plannedDate, focusPosition) => repo.prepare({description:'Synthetic', plannedDate, focusPosition});
  const today = Array.from({length:13}, () => create(day, 2)).sort((a,b) => a.entityId.localeCompare(b.entityId));
  const earlier = Array.from({length:1001}, (_, i) => create(i < 1000 ? '2028-02-28' : '2026-12-31', i - 1));
  const yesterday = Array.from({length:9}, (_, i) => create('2028-02-29', i));
  const toPlan = Array.from({length:8}, (_, i) => create(null, i));
  await repo.request('actionIndex', {records:[...today, ...earlier, ...yesterday, ...toPlan, create('2028-03-02', 0)].reverse()});
  const pages = await firstPages(repo);
  for (const [index, rows] of [today, toPlan, yesterday, earlier].entries()) {
    assert.deepEqual(pages[index], {actions:rows.slice(0,7), hasMore:true});
    const offset = rows.length - 2;
    assert.deepEqual(await planPage(repo, groups[index], {day, offset}), {actions:rows.slice(offset), hasMore:false});
  }
  assert.deepEqual(await planNeighbors(repo, today[6], {day}), {
    actions:today.slice(4,9), index:2, hasBefore:true, hasAfter:true
  });
  assert.deepEqual(await planNeighbors(repo, today[0], {day}), {
    actions:today.slice(0,3), index:0, hasBefore:false, hasAfter:true
  });
  assert.deepEqual(await planPage(repo, 'today', {day, before:today[4], limit:4}), {actions:today.slice(0,4), hasMore:false});
  assert.deepEqual(await planPage(repo, 'today', {day, after:today[8], limit:4}), {actions:today.slice(9), hasMore:false});
  await assert.rejects(planNeighbors(repo, {...today[2], revision:crypto.randomUUID()}, {day}), /changed/);
  await assert.rejects(planPage(repo, 'today', {day, limit:101}), /Invalid plan/);
});

test('failed reconciliation remains retryable and a switched workspace cannot receive the pending append', async t => {
  const [a, b] = await profiles(t);
  const original = await reopen(a, async repo => (await repo.save({description:'Keep here'})).record);
  let active = a;
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  let hold = false;
  const repo = new ActionRepository(async (cmd, args) => {
    if (cmd === 'actionFiles' && hold) { started.resolve(); await resume.promise; }
    return active.adapter(cmd, args);
  });
  await repo.open({cached:true});
  a.fail(cmd => cmd === 'actionFiles');
  await assert.rejects(planPage(repo, 'today', {day}), /Injected storage failure/);
  hold = true;
  const append = planToday(repo, original, day);
  await started.promise;
  active = b;
  resume.resolve();
  await assert.rejects(append, /Workspace changed/);
  await repo.open({cached:true});
  assert.deepEqual((await planPage(repo, 'today', {day})).actions, []);
  await reopen(a, async fresh => assert.deepEqual(await fresh.history(original.entityId), [original]));
  await reopen(b, async fresh => assert.deepEqual((await fresh.query()).actions, []));
});

test('a reorder guard can recheck adjacent rows inside the save queue and fails closed on read error', async t => {
  const fixture = await storageFixture();
  t.after(() => fixture.close());
  const repo = new ActionRepository(fixture.adapter);
  await repo.open();
  const save = async position => (await repo.save({description:String(position), plannedDate:day, focusPosition:position})).record;
  const a = await save(1), b = await save(2);
  const move = () => repo.saveReviewed({...a, focusPosition:3}, a, async () => {
    const neighbors = await planNeighbors(repo, a, {day, inCommit:true});
    assert.deepEqual(neighbors.actions, [a,b]);
  });
  fixture.fail((cmd, args) => cmd === 'actionQuery' && args.planGroup === 'today');
  await assert.rejects(move(), /Injected storage failure/);
  assert.deepEqual(await repo.history(a.entityId), [a]);
  const moved = await move();
  assert.deepEqual((await planPage(repo, 'today', {day})).actions, [b,moved.record]);
});
