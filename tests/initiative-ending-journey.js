import assert from 'node:assert/strict';
import {ActionRepository} from '../web/actions.js';
import {InitiativeRepository} from '../web/initiatives.js';

export async function endingJourney(page, fixture) {
  const peer = fixture.connect();
  const actions = new ActionRepository(peer.adapter), initiatives = new InitiativeRepository(peer.adapter);
  const panel = page.locator('#initiative-drawer');
  const choice = action => panel.locator(`select[data-action="${action.entityId}"]`);
  const current = async (repository, record) => (await repository.query({entityId: record.entityId})).actions[0];
  async function reload() {
    await page.reload();
    await page.getByRole('heading', {name: '当前重点', level: 2, exact: true}).waitFor();
    await page.locator('[data-view=initiatives]').click();
  }
  async function save() {
    await page.locator('#initiative-save').click();
    await page.waitForFunction(() => !document.querySelector('#initiative-form').inert);
  }
  try {
    await actions.open(); await initiatives.open();
    const initiative = (await initiatives.save({title: 'Orders', goal: '', progress: '', status: 'active'})).record;
    const initiativeId = initiative.entityId;
    const add = async description => (await actions.save({description, initiativeId})).record;
    const task = await add('Obsolete task'), sibling = await add('Keep this choice');
    await reload();
    await page.locator(`#items [data-initiative-id="${initiativeId}"]`).click();
    await page.locator('#workspace-overview').click();
    await page.locator('#initiative-status').selectOption('ended');
    await choice(sibling).selectOption('completed');
    await choice(task).selectOption('canceled');
    const updated = (await actions.save({...task, description: 'Process new order', status: 'in-progress'}, task)).record;
    await save();
    await actions.open(); await initiatives.open();
    assert.deepEqual(await current(actions, task), updated);
    assert.equal((await actions.history(task.entityId)).length, 2);
    assert.equal((await current(initiatives, initiative)).status, 'active');
    assert.equal(await choice(task).inputValue(), '');
    assert.equal(await choice(sibling).inputValue(), 'completed');
    assert.match(await choice(task).locator('..').innerText(), /Process new order.*进行中/);
    await reload();
    await page.locator('#initiative-recover').click();
    assert.equal(await choice(task).inputValue(), '');
    assert.equal(await choice(sibling).inputValue(), 'completed');
    await choice(task).selectOption('independent');
    await save();
    await panel.waitFor({state: 'hidden'});
    assert.equal((await current(initiatives, initiative)).status, 'ended');
    assert.equal((await current(actions, task)).initiativeId, null);
    assert.equal((await current(actions, sibling)).status, 'completed');
    console.log('PASS ending after a peer edit, draft recovery and fresh review');
  } finally { await peer.close(); }
}
