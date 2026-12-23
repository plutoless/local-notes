import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {dailyPlan, leaveUnplanned, planToday} from '../web/actions.js';
import {focusPosition} from '../web/react/focus-model.ts';
import {profiles, snapshot, deliver, reopen} from './workspace-exchange.js';

for (const first of ['current', 'revision']) {
  test(`two Mac profiles retain offline edits and both plan branches when ${first} arrives first`, async t => {
    const [a, b] = await profiles(t);
    const [base, left, right] = await reopen(a, async repo => {
      const save = async description => (await repo.save({description, plannedDate:'2026-12-28', focusPosition:1})).record;
      return [await save('Shared'), await save('Left'), await save('Right')];
    });
    await deliver(await snapshot(a), b);
    const edit = (profile, own, day, position) => reopen(profile, async repo => {
      assert.equal(repo.workspaceId, base.workspaceId);
      await repo.save({...own, description:own.description + ' edited'}, own);
      return (await repo.save({...base, plannedDate:day, focusPosition:position}, base)).record;
    });
    const one = await edit(a, left, '2026-12-25', 0);
    const two = await edit(b, right, '2026-12-28', 3);
    const frozen = [await snapshot(a), await snapshot(b)];
    for (const [receiver, incoming, remote] of [[a, frozen[1], two], [b, frozen[0], one]]) {
      const path = first === 'current' ? `LocalNotesData/actions/${base.entityId}.json`
        : `LocalNotesData/revisions/${base.entityId}/${remote.revision}.json`;
      await deliver([[path, incoming.get(path)]], receiver);
      const checkConflict = async repo => {
        const [view] = (await repo.query({entityId:base.entityId})).actions;
        assert.equal(view.syncState, 'conflict');
        assert.equal(view.focusPosition, null);
        assert.equal(view.plannedDate, null);
        for (const day of [one.plannedDate, two.plannedDate]) {
          const {today, prior, toPlan} = await dailyPlan(repo, day);
          assert.ok(![...today, ...prior, ...toPlan].some(row => row.entityId === base.entityId));
        }
        assert.deepEqual(new Set(repo.conflicts.get(base.entityId).tips), new Set([one, two]));
      };
      await reopen(receiver, checkConflict);
      await deliver(incoming, receiver);
      await receiver.removeIndex();
      await reopen(receiver, async repo => {
        await checkConflict(repo);
        const actions = (await repo.query()).actions;
        assert.equal(actions.length, 3);
        for (const own of [left, right]) {
          assert.equal(actions.find(row => row.entityId === own.entityId).description, own.description + ' edited');
        }
      });
    }
    const choice = first === 'current' ? two : {...two, focusPosition:null, plannedDate:null};
    const merged = await reopen(a, async repo => (await repo.resolve(base.entityId, choice)).record);
    assert.deepEqual(new Set(merged.parents), new Set([one.revision, two.revision]));
    await deliver(await snapshot(a), b);
    for (const profile of [a, b]) {
      await reopen(profile, async repo => {
        assert.equal(repo.conflicts.size, 0);
        assert.deepEqual((await repo.query({entityId:base.entityId})).actions, [merged]);
        assert.equal(merged.plannedDate, choice.plannedDate);
        assert.equal(merged.focusPosition, choice.focusPosition);
        const ids = (await dailyPlan(repo, two.plannedDate)).today.map(row => row.entityId);
        assert.deepEqual(ids, [left.entityId, right.entityId].sort().concat(choice.plannedDate ? [base.entityId] : []));
      });
    }
  });
}

test('a delayed parent blocks review until it arrives, without copying private indexes', async t => {
  const [a, b] = await profiles(t);
  const base = await reopen(a, async repo => (await repo.save({description:'Original', focusPosition:0})).record);
  await deliver(await snapshot(a), b);
  const [parent, child] = await reopen(a, async repo => {
    const parent = (await repo.save({...base, description:'Parent'}, base)).record;
    return [parent, (await repo.save({...parent, description:'Child'}, parent)).record];
  });
  const privateTerms = ['alpha-index-only', 'beta-index-only'];
  for (const [index,profile] of [a,b].entries()) {
    await profile.adapter('referencePut', {workspaceId:base.workspaceId, record:{path:'reference.md'}, search:privateTerms[index]});
  }
  const files = await snapshot(a, privateTerms);
  const missing = `LocalNotesData/revisions/${base.entityId}/${parent.revision}.json`;
  await deliver([...files].filter(([path]) => path !== missing), b);
  await reopen(b, async repo => {
    const [row] = (await repo.query()).actions;
    assert.equal(row.syncState, 'incomplete');
    assert.equal(row.focusPosition, null);
    await assert.rejects(repo.resolve(base.entityId, child), /Wait for complete/);
  });
  await deliver([[missing, files.get(missing)]], b);
  await reopen(b, async repo => assert.deepEqual((await repo.query()).actions, [child]));
  for (const [index,profile] of [a,b].entries()) {
    for (const name of ['actions.sqlite', 'references.sqlite']) {
      const db = await readFile(join(profile.privateRoot, 'Workspaces', base.workspaceId, name));
      assert.ok(db.includes('SQLite format 3'));
    }
    const search = term => profile.adapter('referenceQuery', {workspaceId:base.workspaceId, search:term});
    assert.equal((await search(privateTerms[index])).total, 1);
    assert.equal((await search(privateTerms[1-index])).total, 0);
    await snapshot(profile, privateTerms);
  }
});

test('a second Mac can reorder and remove Today after upgrade, even with stale Current Focus files', async t => {
  const [a,b] = await profiles(t);
  const day = '2026-12-25';
  const legacy = await reopen(a, async repo => {
    // Old Current Focus wrote no date, including on the current copy.
    const seed = async (description, position, dueDate = null) => {
      const record = repo.prepare({description, dueDate, focusPosition:position});
      delete record.plannedDate;
      const text = JSON.stringify(record);
      await repo.request('actionWrite', {path:`revisions/${record.entityId}/${record.revision}.json`, text});
      await repo.request('actionWrite', {path:`actions/${record.entityId}.json`, text});
      return record;
    };
    const last = await seed('Last', 4);
    const first = await seed('First', 0, '2026-12-31');
    const middle = await seed('Middle', 2);
    return [first, middle, last];
  });
  const old = await snapshot(a);
  await deliver(old, b);
  const check = (profile, today, toPlan) => reopen(profile, async repo => {
    assert.equal(repo.workspaceId, legacy[0].workspaceId);
    assert.deepEqual(await dailyPlan(repo, day), {day,today,toPlan,prior:[]});
    assert.equal((await repo.query()).actions.length, 3);
  });
  for (const profile of [a,b]) {
    await check(profile, [], legacy);
    await check(profile, [], legacy);
    assert.deepEqual(await snapshot(profile), old);
  }
  const [first,middle,last] = legacy;
  const selected = await reopen(a, async repo => {
    const chosen = [];
    for (const action of [first,last,middle]) chosen.push((await planToday(repo, action, day)).record);
    await repo.save({...chosen[2], focusPosition:focusPosition(chosen, 2, -1)}, chosen[2]);
    return (await dailyPlan(repo, day)).today;
  });
  assert.deepEqual(selected.map(row => row.entityId), legacy.map(row => row.entityId));
  assert.equal(selected[0].dueDate, first.dueDate);
  const outbound = await snapshot(a);
  await deliver(outbound, b);
  await check(b, selected, []);
  const changed = await reopen(b, async repo => {
    const {today} = await dailyPlan(repo, day);
    const moved = (await repo.save({...today[1], focusPosition:focusPosition(today, 1, -1)}, today[1])).record;
    await leaveUnplanned(repo, today[2]);
    return [moved, today[0]];
  });
  await deliver(await snapshot(b), a);
  for (const profile of [a,b]) {
    await check(profile, changed, []);
    for (const delayed of [old, outbound, old]) {
      await deliver(delayed, profile);
      await profile.removeIndex();
      await check(profile, changed, []);
    }
    await reopen(profile, async repo => {
      const [removed] = (await repo.query({entityId:last.entityId})).actions;
      assert.equal(removed.focusPosition, null);
      assert.equal(removed.plannedDate, null);
      for (const record of legacy) {
        const path = `LocalNotesData/revisions/${record.entityId}/${record.revision}.json`;
        assert.deepEqual(await readFile(join(profile.root, path)), old.get(path));
      }
    });
  }
});
