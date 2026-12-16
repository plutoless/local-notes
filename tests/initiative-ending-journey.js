import assert from 'node:assert/strict';
import {rename, writeFile} from 'node:fs/promises';
import {basename, join} from 'node:path';
import {ActionRepository} from '../web/actions.js';
import {InitiativeRepository} from '../web/initiatives.js';

export async function endingJourney(page, fixture) {
  const peer = fixture.connect();
  const actions = new ActionRepository(peer.adapter), initiatives = new InitiativeRepository(peer.adapter);
  const panel = page.locator('#initiative-drawer');
  const choice = action => panel.locator(`select[data-action="${action.entityId}"]`);
  const current = async (repository, record) => (await repository.query({entityId: record.entityId})).actions[0];
  function failNextInitiativeWrite(initiative) {
    fixture.fail((cmd, args) => cmd === 'actionWrite' && args.path.startsWith(`revisions/${initiative.entityId}/`));
  }
  async function reload() {
    await page.reload();
    await page.getByRole('heading', {name: '当前重点', level: 2, exact: true}).waitFor();
    await page.locator('[data-view=initiatives]').click();
  }
  async function restore() {
    await reload();
    await page.locator('#initiative-recover').click();
    await panel.waitFor({state: 'visible'});
  }
  async function save() {
    await page.locator('#initiative-save').click();
    await page.waitForFunction(() => !document.querySelector('#initiative-form').inert);
  }
  async function start(title, reopen = false) {
    const initiative = (await initiatives.save({title, goal: '', progress: '', status: 'active'})).record;
    const initiativeId = initiative.entityId;
    const add = async description => (await actions.save({description, initiativeId})).record;
    const initial = await add('Obsolete task'), sibling = await add('Keep this choice');
    const completed = reopen && (await actions.save({...initial, status: 'completed'}, initial)).record;
    const task = reopen ? (await actions.save({...completed, status: 'in-progress'}, completed)).record : initial;
    await reload();
    await page.locator(`#items [data-initiative-id="${initiativeId}"]`).click();
    await page.locator('#workspace-overview').click();
    await page.locator('#initiative-status').selectOption('ended');
    await choice(sibling).selectOption('completed');
    await choice(task).selectOption('canceled');
    return {initiative, task, sibling, add};
  }
  async function checkReview(initiative, updated, revisions) {
    await actions.open(); await initiatives.open();
    assert.deepEqual(await current(actions, updated), updated);
    assert.equal((await actions.history(updated.entityId)).length, revisions);
    assert.equal((await current(initiatives, initiative)).status, 'active');
    assert.equal(await choice(updated).inputValue(), '');
    assert.equal(await choice(updated).isEnabled(), true);
    assert.match(await choice(updated).locator('..').innerText(), /Process new order.*进行中/);
  }
  try {
    await actions.open(); await initiatives.open();
    const original = (await initiatives.save({title: 'Metadata only', goal: '', progress: '', status: 'active'})).record;
    await reload();
    await page.locator(`#items [data-initiative-id="${original.entityId}"]`).click();
    await page.locator('#workspace-overview').click();
    await page.locator('#initiative-progress').fill('Local changes');
    await initiatives.save({...original, progress: 'Peer changes'}, original);
    await save();
    assert.equal(await panel.isVisible(), true);
    assert.equal(await panel.locator('#initiative-ending').evaluate(node => node.open), false);
    assert.doesNotMatch(await panel.locator('#initiative-save-state').innerText(), /未完成行动/);
    await page.locator('#initiative-discard').click();
    await page.getByRole('button', {name: '放弃更改并离开', exact: true}).click();
    await panel.waitFor({state: 'hidden'});
    const {initiative, task, sibling, add} = await start('Orders');
    const updated = (await actions.save({...task, description: 'Process new order', status: 'in-progress'}, task)).record;
    await save();
    await checkReview(initiative, updated, 2);
    assert.equal(await choice(sibling).inputValue(), 'completed');
    await restore();
    await checkReview(initiative, updated, 2);
    assert.equal(await choice(sibling).inputValue(), 'completed');
    await choice(task).selectOption('independent');
    const moved = (await actions.save({...updated, initiativeId: null}, updated)).record;
    const added = await add('New work');
    await save();
    assert.equal(await choice(task).count(), 0);
    assert.equal(await choice(added).inputValue(), '');
    assert.equal(await choice(sibling).inputValue(), 'completed');
    await choice(added).selectOption('independent');
    await save();
    await panel.waitFor({state: 'hidden'});
    assert.equal((await current(initiatives, initiative)).status, 'ended');
    assert.deepEqual(await current(actions, task), moved);
    assert.equal((await current(actions, added)).initiativeId, null);
    assert.equal((await current(actions, sibling)).status, 'completed');
    console.log('PASS ending after peer edits, draft recovery, added and moved-away Actions');

    for (const restored of [false, true]) {
      const {initiative, task, sibling} = await start(restored ? 'Restored retry' : 'Live retry');
      failNextInitiativeWrite(initiative);
      await save();
      assert.equal(await choice(task).isDisabled(), true);
      const canceled = await current(actions, task), completed = await current(actions, sibling);
      assert.equal(canceled.status, 'canceled');
      assert.equal(completed.status, 'completed');
      assert.equal((await current(initiatives, initiative)).status, 'active');
      const reopened = (await actions.save({...canceled, status: 'in-progress', description: 'Process new order'}, canceled)).record;
      if (restored) await restore();
      await save();
      await checkReview(initiative, reopened, 3);
      assert.match(await panel.locator('#initiative-committed-actions').innerText(), /已保存 1 项行动处理/);
      assert.match(await panel.locator('#initiative-save-state').innerText(), /选择处理方式/);
      await choice(task).selectOption('independent');
      await save();
      await panel.waitFor({state: 'hidden'});
      await actions.open(); await initiatives.open();
      assert.equal((await current(initiatives, initiative)).status, 'ended');
      assert.deepEqual(await current(actions, sibling), completed);
      assert.equal((await actions.history(sibling.entityId)).length, 2);
      const independent = await current(actions, task);
      assert.equal(independent.initiativeId, null);
      assert.equal(independent.status, 'in-progress');
      assert.deepEqual(independent.parents, [reopened.revision]);
      console.log('PASS reopened Action and retained sibling on', restored ? 'restored retry' : 'live retry');
    }

    for (const scenario of ['Incomplete move', 'Missing evidence', 'Only completed ancestor']) {
      const missing = await start(scenario, scenario === 'Only completed ancestor');
      const data = join(fixture.root, 'LocalNotesData');
      const paths = [join(data, 'actions', missing.task.entityId + '.json'), join(data, 'revisions', missing.task.entityId, missing.task.revision + '.json')];
      if (scenario === 'Incomplete move') {
        await actions.save({...missing.task, initiativeId: null}, missing.task);
        paths.shift();
      }
      for (const path of paths) await rename(path, path + '.unavailable');
      await save();
      assert.equal((await current(initiatives, missing.initiative)).status, 'active');
      assert.equal(await choice(missing.sibling).inputValue(), 'completed');
      await save();
      assert.equal((await current(initiatives, missing.initiative)).status, 'active');
      await restore();
      assert.match(await panel.locator('#initiative-ending-help').innerText(), /无法核实/);
      await save();
      assert.equal((await current(initiatives, missing.initiative)).status, 'active');
      assert.match(await panel.locator('#initiative-ending-help').innerText(), /无法核实/);
      for (const path of paths) await rename(path + '.unavailable', path);
      await save();
      if (scenario === 'Incomplete move') {
        await panel.waitFor({state: 'hidden'});
        assert.equal((await current(initiatives, missing.initiative)).status, 'ended');
        assert.equal((await current(actions, missing.task)).initiativeId, null);
        continue;
      }
      assert.equal(await choice(missing.task).inputValue(), '');
      assert.equal(await choice(missing.sibling).inputValue(), 'completed');
      await choice(missing.task).selectOption('independent');
      await save();
      await panel.waitFor({state: 'hidden'});
      assert.equal((await current(initiatives, missing.initiative)).status, 'ended');
      assert.equal((await current(actions, missing.task)).initiativeId, null);
    }
    console.log('PASS missing history, surviving ancestor and unresolved move across refresh and reload');

    const conflict = await start('Unresolved copy');
    const conflictPath = join(fixture.root, 'LocalNotesData', 'actions', conflict.task.entityId + '.json');
    await writeFile(conflictPath, JSON.stringify({...conflict.task, description: 'Contradictory copy'}));
    await save();
    assert.equal(await choice(conflict.task).isDisabled(), true);
    assert.equal(await choice(conflict.sibling).inputValue(), 'completed');
    await writeFile(conflictPath, JSON.stringify(conflict.task));
    await save();
    assert.equal((await current(initiatives, conflict.initiative)).status, 'active');
    assert.equal(await choice(conflict.task).isEnabled(), true);
    assert.equal(await choice(conflict.task).inputValue(), '');
    await choice(conflict.task).selectOption('independent');
    await save();
    await panel.waitFor({state: 'hidden'});
    assert.equal((await current(initiatives, conflict.initiative)).status, 'ended');

    const receipt = await start('Missing committed history');
    failNextInitiativeWrite(receipt.initiative);
    await save();
    const handledTask = await current(actions, receipt.task);
    const files = [join(fixture.root, 'LocalNotesData', 'actions', handledTask.entityId + '.json'),
      join(fixture.root, 'LocalNotesData', 'revisions', handledTask.entityId)];
    for (const file of files) await rename(file, join(fixture.root, basename(file) + '.unavailable'));
    await save();
    assert.equal((await current(initiatives, receipt.initiative)).status, 'active');
    await restore();
    assert.match(await panel.locator('#initiative-ending-help').innerText(), /无法核实/);
    await save();
    assert.equal((await current(initiatives, receipt.initiative)).status, 'active');
    for (const file of files) await rename(join(fixture.root, basename(file) + '.unavailable'), file);
    await save();
    await panel.waitFor({state: 'hidden'});
    assert.equal((await current(initiatives, receipt.initiative)).status, 'ended');
    assert.deepEqual(await current(actions, receipt.task), handledTask);
    assert.equal((await actions.history(receipt.task.entityId)).length, 2);
    console.log('PASS conflict placeholders and missing committed history require resolution');

    const legacy = await start('Legacy draft');
    await page.evaluate(({entityId, workspaceId}) => {
      const key = `initiative-draft:${workspaceId}:${entityId}`;
      const draft = JSON.parse(localStorage.getItem(key));
      for (const [id, decision] of Object.entries(draft.decisions)) draft.decisions[id] = decision.kind;
      localStorage.setItem(key, JSON.stringify(draft));
    }, legacy.initiative);
    await restore();
    assert.equal(await choice(legacy.task).inputValue(), '');
    assert.equal(await choice(legacy.sibling).inputValue(), '');
    await save();
    assert.deepEqual(await current(actions, legacy.task), legacy.task);
    assert.deepEqual(await current(actions, legacy.sibling), legacy.sibling);
    assert.equal((await current(initiatives, legacy.initiative)).status, 'active');
    await choice(legacy.task).selectOption('canceled');
    await choice(legacy.sibling).selectOption('completed');
    failNextInitiativeWrite(legacy.initiative);
    await save();
    const handled = await current(actions, legacy.task);
    assert.equal(handled.status, 'canceled');
    assert.equal((await current(initiatives, legacy.initiative)).status, 'active');
    await save();
    await panel.waitFor({state: 'hidden'});
    await actions.open(); await initiatives.open();
    assert.equal((await current(initiatives, legacy.initiative)).status, 'ended');
    assert.deepEqual(await current(actions, legacy.task), handled);
    assert.equal((await actions.history(legacy.sibling.entityId)).length, 2);
    console.log('PASS legacy choices require review and an unchanged retry only ends the Initiative');
  } finally { await peer.close(); }
}
