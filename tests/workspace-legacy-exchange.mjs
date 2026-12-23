// Run explicitly with node --test tests/workspace-legacy-exchange.mjs in a
// checkout containing the last Current Focus client. No network fetch required.
import {test, before, after} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {dailyPlan, planToday} from '../web/actions.js';
import {profiles, snapshot, deliver, reopen} from './workspace-exchange.js';

const oldCommit = 'a100ccb6cf97c0ce3cd90f9ba1d396a8c803852b';
const directory = await mkdtemp(join(tmpdir(), 'localnotes-current-focus-'));
let CurrentFocus;
after(() => rm(directory, {recursive:true}));
before(async () => {
  await writeFile(join(directory, 'package.json'), '{"type":"module"}');
  for (const name of ['actions.js', 'core.js', 'revision-graph.js']) {
    const bytes = execFileSync('git', ['show', oldCommit + ':web/' + name], {
      env:{...process.env, GIT_NO_LAZY_FETCH:'1'},
    });
    await writeFile(join(directory, name), bytes);
  }
  CurrentFocus = (await import(pathToFileURL(join(directory, 'actions.js')))).ActionRepository;
});

// The old editor submitted form fields only. Its Current Focus menu, by
// contrast, spread the entire row, retaining fields unknown to that client.
const edit = async (repo, row, description) => (await repo.save({
  description, status:row.status, initiativeId:'', dueDate:'', waitingOn:'', sources:[],
}, row)).record;

for (const scenario of ['two edits', 'remove', 'edit after removal', 'explicit null', 'reorder', 'rename then reorder']) {
  test(`Current Focus → Today → Current Focus (${scenario}) preserves both disks after upgrade`, async t => {
    const [a,b] = await profiles(t);
    const day = '2026-12-28';
    const old = new CurrentFocus(a.adapter);
    await old.open();
    const original = (await old.save({description:'Original', focusPosition:2})).record;
    await deliver(await snapshot(a), b);
    const planned = await reopen(b, async repo => {
      assert.deepEqual((await dailyPlan(repo, day)).toPlan, [original]);
      return (await planToday(repo, original, day)).record;
    });
    await deliver(await snapshot(b), a);
    await old.open();
    const [received] = (await old.query({focus:true})).actions;
    assert.deepEqual(received, planned);
    let changed;
    if (scenario === 'two edits') {
      changed = await edit(old, await edit(old, received, 'First edit'), 'Second edit');
    } else if (scenario === 'rename then reorder') {
      const renamed = await edit(old, received, 'Renamed on the old Mac');
      changed = (await old.save({...renamed, focusPosition:3}, renamed)).record;
      assert.equal(Object.hasOwn(changed, 'plannedDate'), false);
    } else if (scenario === 'explicit null') {
      changed = (await old.save({...received, plannedDate:null}, received)).record;
      changed = await edit(old, changed, 'Explicitly undated');
    } else {
      changed = (await old.save({...received, focusPosition:scenario === 'reorder' ? 3 : null}, received)).record;
      if (scenario === 'edit after removal') changed = await edit(old, changed, 'Still removed');
    }
    const files = await snapshot(a);
    await deliver([...files].reverse(), b);
    for (const profile of [a,b]) {
      await profile.removeIndex();
      await reopen(profile, async repo => {
        const [row] = (await repo.query()).actions;
        assert.equal(row.syncState, undefined);
        assert.equal(row.revision, changed.revision);
        assert.equal(row.description, changed.description);
        assert.equal(row.focusPosition, changed.focusPosition);
        const dated = ['two edits', 'reorder', 'rename then reorder'].includes(scenario);
        assert.equal(row.plannedDate ?? null, dated ? day : null);
        assert.deepEqual(await dailyPlan(repo, day), {
          day, today:dated ? [row] : [], toPlan:scenario === 'explicit null' ? [row] : [], prior:[],
        });
      });
      assert.deepEqual(await snapshot(profile), files);
    }
  });
}
