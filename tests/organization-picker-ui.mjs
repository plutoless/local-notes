import {openFullWorkspace} from './packaged-page.js';
import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {chromium} from 'playwright';
import {enterNoteEditing} from './form-journeys.js';
import {storageFixture} from './action-adapter.js';

const a = await storageFixture(), b = await storageFixture();
const id = async fixture => (await fixture.adapter('workspace')).workspaceId;
const aId = await id(a), bId = await id(b);
assert.notEqual(aId, bId);
await writeFile(a.root + '/reference.md', 'First fragment. '.repeat(900));
await writeFile(b.root + '/reference.md', 'Independent B note.');
const browser = await chromium.launch({executablePath: process.env.CHROME_PATH});
try {
  const page = await browser.newPage();
  let active = a, picker, picks = 0;
  const sends = [];
  await page.exposeFunction('bridge', async request => {
    try {
      switch (request.cmd) {
        case 'choose':
          picks++;
          return await new Promise(resolve => { picker = resolve; });
        case 'aiSettings':
          return {address: 'https://controlled.example', model: 'synthetic', configured: true};
        case 'aiAnalyze':
          return await new Promise(resolve => {
            sends.push({batch: JSON.parse(request.messages[1].content), resolve, workspaceId: request.workspaceId});
          });
        case 'aiCancel':
          return {};
        case 'read':
          assert.equal(request.workspaceId, await id(active));
          return {text: await readFile(active.root + '/' + request.path, 'utf8')};
        default:
          return await active.adapter(request.cmd, request);
      }
    } catch (error) { return {error: error.message}; }
  });
  await page.addInitScript(() => {
    window.deliveries = {};
    window.NotesNative = {request: async message => {
      const request = JSON.parse(message);
      window.nativeReply(request.id, await window.bridge(request));
      window.deliveries[request.cmd] = (window.deliveries[request.cmd] || 0) + 1;
    }};
  });
  await page.route('https://notes.test/**', async route => {
    const name = new URL(route.request().url()).pathname.slice(1) || 'index.html';
    await route.fulfill({body: await readFile(new URL('../build/web/' + name, import.meta.url)),
      contentType: name.endsWith('.js') ? 'text/javascript' : name.endsWith('.css') ? 'text/css' : 'text/html'});
  });
  await openFullWorkspace(page);
  await page.locator('[data-view=organize]').click();
  const selection = page.locator('#ai-selection input'), send = page.locator('#ai-send');
  async function preview() {
    await selection.check();
    await page.locator('#ai-preview').click();
    await page.waitForFunction(() => !document.querySelector('#ai-send').disabled);
  }
  async function openPicker() {
    picker = null;
    if (!await page.locator('#choose').isVisible()) await page.locator('.directory-details summary').click();
    await page.locator('#choose').click();
    await waitUntil(() => picker, 'picker opened');
  }
  async function dismiss(result) {
    picker(result);
    await page.waitForFunction(count => window.deliveries.choose === count, picks);
  }
  await preview();
  await page.locator('#ai-request-details summary').click();
  const original = await page.locator('#ai-input').innerText();
  assert.match(original, /reference\.md/);
  for (const result of [{cancelled: true}, {unchanged: true}, {error: 'Synthetic invalid Workspace'}]) {
    await openPicker();
    await dismiss(result);
    assert.equal(await selection.isVisible(), true, 'Organize selection stays visible');
    assert.equal(await selection.isChecked(), true);
    assert.equal(await page.locator('#ai-input').innerText(), original);
    assert.equal(await send.isEnabled(), true);
    assert.equal(sends.length, 0);
  }
  console.log('PASS idle preview, cancel, same Workspace and picker error');
  const status = page.locator('#ai-status');
  const empty = {text: '{"candidates":[]}'};
  const received = async index => {
    await waitUntil(() => sends[index], 'approved fragment ' + (index + 1));
    assert.equal(sends[index].workspaceId, aId);
    return sends[index];
  };
  await send.click();
  for (const [index, result] of [[0, {cancelled: true}], [1, {unchanged: true}]]) {
    const flight = await received(index);
    await openPicker();
    flight.resolve(empty);
    await received(index + 1);
    assert.match(await status.innerText(), new RegExp('已完成 ' + (index + 1) + ' 个'));
    await dismiss(result);
    assert.equal(await selection.isChecked(), true);
  }
  sends[2].resolve(empty);
  await page.getByText('已完成 3 / 3 个片段。建议仍需核对当前适用性。', {exact: true}).waitFor();
  assert.deepEqual(sends.map(s => s.batch.start), [0, 6000, 12000]);
  console.log('PASS approved fragments advance during both open pickers exactly once');

  function suggestion(flight, content) {
    const {fragmentId, text} = flight.batch;
    return {text: JSON.stringify({candidates: [{type: 'action', content, placement: 'A',
      reasoning: 'Synthetic evidence', relevance: 'For review', sources: [{fragmentId, quote: text.slice(0, 20)}]}]})};
  }
  async function records(fixture, workspaceId) {
    const {actions} = await fixture.adapter('actionQuery', {workspaceId, entityType: 'candidate'});
    const {files} = await fixture.adapter('actionFiles', {workspaceId, entityType: 'candidate'});
    return {descriptions: actions.map(r => r.description).sort(), files};
  }
  for (const late of ['success', 'failure']) {
    const first = sends.length;
    await preview();
    await send.click();
    const saved = await received(first);
    saved.resolve(suggestion(saved, 'Saved in A'));
    const inflight = await received(first + 1);
    const beforeA = await records(a, aId);
    assert.deepEqual(beforeA.descriptions, ['Saved in A']);
    assert.ok(Object.keys(beforeA.files).some(path => path.startsWith('candidates/')));
    await openPicker();
    active = b;
    await dismiss({});
    await page.waitForFunction(() => document.querySelector('#ai-status').textContent.startsWith('请选择来源笔记，或继续核对'));
    assert.equal(await selection.isChecked(), false);
    assert.equal(await send.isEnabled(), false);
    assert.doesNotMatch(await page.locator('#ai-results').innerText(), /Saved in A/);
    const beforeB = await records(b, bId);
    assert.deepEqual(beforeB, {descriptions: [], files: {}});
    const beforeUI = await page.locator('#organize-tools').innerText();
    inflight.resolve(late === 'failure' ? {error: 'Offline'} : suggestion(inflight, 'Late A result'));
    await page.waitForFunction(count => window.deliveries.aiAnalyze === count, first + 2);
    assert.equal(await page.locator('#organize-tools').innerText(), beforeUI);
    assert.equal(sends.length, first + 2, 'third A fragment stays queued');
    assert.deepEqual(await records(a, aId), beforeA);
    assert.deepEqual(await records(b, bId), beforeB);

    await openPicker();
    active = a;
    await dismiss({});
    await page.getByText('行动：Saved in A', {exact: true}).waitFor();
    await selection.waitFor();
    console.log('PASS committed A → B switch, late ' + late + ', both stores, return to A');
  }

  await page.locator('[data-view=notes]').click();
  await page.locator('#items [data-path="reference.md"]').click();
  await enterNoteEditing(page);
  if (!await page.locator('#choose').isVisible()) await page.locator('.directory-details summary').click();
  const picksBefore = picks;
  const body = page.locator('#body');
  // Trigger the picker in the same input task, before autosave can start.
  await body.evaluate(field => {
    field.value += 'Unsaved synthetic edit';
    field.dispatchEvent(new Event('input', {bubbles: true}));
    document.querySelector('#choose').click();
  });
  await page.getByRole('button', {name: '继续编辑', exact: true}).click();
  await page.waitForFunction(async () => !(await import('/presentation.js')).taskLeavePending());
  assert.equal(picks, picksBefore);
  assert.equal(await body.isEditable(), true);
  assert.match(await body.inputValue(), /Unsaved synthetic edit$/);
  console.log('PASS Continue Editing keeps the picker closed and the draft editable');
} finally {
  await browser.close();
  await Promise.all([a.close(), b.close()]);
}

async function waitUntil(condition, description) {
  const deadline = Date.now() + 5000;
  while (!condition() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(condition(), description);
}
