import {readFile, writeFile, readdir, stat, mkdir, rename} from 'node:fs/promises';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {closeNoteInfo, showReaderDetails} from './form-journeys.js';
import {storageFixture} from './action-adapter.js';
const evidence = 'docs/validation/issue46';
const fixture = await storageFixture();
let activeFixture = fixture, alternateFixture;
let delayTopic = false, releaseTopic;
let rejectReceipt = false, interrupted;
const browser = await chromium.launch({headless: true, ...(process.env.CHROME_PATH ? {executablePath: process.env.CHROME_PATH} : {})});
await mkdir(evidence, {recursive: true});
try {
  const page = await browser.newPage({viewport: {width: 1180, height: 800}});
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  const sourcePath = join(fixture.root, 'reference.md');
  await page.exposeFunction('bridge', async request => {
    try {
      if (request.cmd === 'actionWrite' && delayTopic) { delayTopic = false; await new Promise(resolve=>{releaseTopic=resolve;}); }
      if (request.cmd === 'workspace' || request.cmd === 'metadata' || (request.cmd.startsWith('action') || request.cmd.startsWith('reference'))) {
        const result = await activeFixture.adapter(request.cmd, request);
        if (rejectReceipt && request.cmd === 'actionWrite' && request.path.startsWith('revisions/')) {
          rejectReceipt = false;
          interrupted = JSON.parse(request.text);
          throw Error('Acknowledgement lost');
        }
        return result;
      }
      if (request.cmd === 'choose') { activeFixture = alternateFixture || fixture; return {}; }
      const workspace = await activeFixture.adapter('workspace');
      if (request.workspaceId !== workspace.workspaceId) throw Error('Workspace changed; reopen the note');
      const path = join(activeFixture.root, request.path || '');
      switch (request.cmd) {
        case 'metadata':
        case 'list': {
          const notes = [];
          for (const name of await readdir(activeFixture.root)) if (name.endsWith('.md')) notes.push({path: name, size: (await stat(join(activeFixture.root, name))).size, modified: (await stat(join(activeFixture.root, name))).mtimeMs / 1000});
          return {notes, root: activeFixture.root};
        }
        case 'move': if (await readFile(path, 'utf8') !== request.expected) throw Error('CONFLICT'); await mkdir(join(activeFixture.root, request.target, '..'), {recursive:true}); await rename(path, join(activeFixture.root, request.target)); return {};
        case 'read': return {text: await readFile(path, 'utf8')};
        case 'save': if (await readFile(path, 'utf8') !== request.expected) throw Error('CONFLICT'); await writeFile(path, request.text); return {};
        case 'create': await mkdir(join(path, '..'), {recursive:true}); await writeFile(path, request.text, {flag: 'wx'}); return {};
        default: throw Error('Unhandled bridge command');
      }
    } catch (error) { return {error: error.message}; }
  });
  await page.addInitScript(() => { window.NotesNative = {request: async message => { const request = JSON.parse(message); window.nativeReply(request.id, await window.bridge(request)); }}; });
  const assets = process.env.LIBRARY_ASSETS_DIR || 'build/web';
  const manifest = JSON.parse(await readFile(join(assets, 'asset-manifest.json'), 'utf8'));
  await page.route('https://notes.test/**', async route => {
    const name = new URL(route.request().url()).pathname.slice(1) || 'index.html';
    if (!Object.hasOwn(manifest, name)) return route.abort();
    await route.fulfill({body: await readFile(join(assets, name)), contentType: manifest[name]});
  });
  await page.goto('https://notes.test/');
  await page.getByRole('heading',{name:'当前重点',exact:true,level:2}).waitFor();
  await page.locator('[data-view=notes]').click();
  await page.locator('#items .card').first().waitFor();
  for (const width of [1180,393]) {
    await page.setViewportSize({width,height:800});
    await page.screenshot({path:join(evidence,`${process.env.LIBRARY_ASSETS_DIR?'before':'after'}-${width}.png`)});
  }
  if (process.env.LIBRARY_ASSETS_DIR) {
    await page.locator('#library-create-topic').click();
    await page.screenshot({path:join(evidence,'before-form-393.png')});
  } else {
    await page.setViewportSize({width:1180,height:800});
    const before = await readFile(sourcePath,'utf8');
    const open = async()=>{await page.locator('#library-create-topic').click(); await page.locator('#topic-name').waitFor();};
    const submit = page.locator('#topic-drawer button[type=submit]');
    await open();
    assert.ok(await page.locator('#topic-name').evaluate(n=>document.activeElement===n));
    await submit.click();
    await page.getByText('请填写主题名称。',{exact:true}).waitFor();
    await page.screenshot({path:join(evidence,'after-invalid.png')});
    await page.locator('#topic-name').fill('   '); await submit.click();
    assert.equal(await page.locator('#topic-name').inputValue(),'   ');
    await page.locator('#topic-name').fill('长期研究主题与资料整理'.repeat(8));
    await page.keyboard.press('Escape');
    await page.getByRole('button',{name:'继续编辑',exact:true}).click();
    assert.ok(await page.locator('#topic-drawer').evaluate(n=>n.open));
    await page.locator('#topic-cancel').click();
    await page.getByRole('button',{name:'继续编辑',exact:true}).click();
    await page.getByRole('button',{name:'关闭新建主题',exact:true}).click();
    await page.getByRole('button',{name:'继续编辑',exact:true}).click();
    // Native top-layer modal rejects focus and activation of background controls.
    await page.locator('#search').evaluate(n=>n.focus());
    assert.equal(await page.locator('#search').evaluate(n=>n===document.activeElement),false);
    for(const key of ['Tab','Shift+Tab']) for(let i=0;i<16;i++){await page.keyboard.press(key);assert.ok(await page.evaluate(()=>document.querySelector('#topic-drawer').contains(document.activeElement)));}
    await page.screenshot({path:join(evidence,'after-drawer-1180.png')});
    await page.setViewportSize({width:393,height:340});
    assert.equal(await page.locator('#topic-drawer').evaluate(n=>Math.round(n.getBoundingClientRect().width)),393);
    await page.screenshot({path:join(evidence,'after-drawer-393-short.png')});
    const footer=await submit.boundingBox();assert.ok(footer.y+footer.height<=340);
    assert.ok((await submit.boundingBox()).height>=44);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
    fixture.fail(cmd=>cmd==='actionWrite');
    await submit.click();
    await page.waitForFunction(()=>document.querySelector('#topic-error').textContent.length>0);
    assert.ok((await page.locator('#topic-name').inputValue()).length>40);
    await page.screenshot({path:join(evidence,'after-failed-393.png')});
    await submit.click();
    await page.waitForFunction(()=>!document.querySelector('#topic-drawer').open);
    await page.waitForFunction(()=>document.querySelector('#library-topic').options.length===3);
    assert.equal(await page.locator('#library-topic option').count(),3);
    assert.ok(await page.locator('#library-create-topic').evaluate(n=>n===document.activeElement));
    const topic=await page.locator('#library-topic option').last().getAttribute('value');
    await page.locator('#library-topic').selectOption(topic);await page.locator('#library-rename-topic').click();
    assert.ok((await page.locator('#topic-name').inputValue()).length>40);
    await page.locator('#topic-name').fill('已保存的主题'); await submit.click();
    await page.waitForFunction(()=>!document.querySelector('#topic-drawer').open);
    await page.locator('#library-rename-topic').click(); assert.equal(await page.locator('#topic-name').inputValue(),'已保存的主题');await page.locator('#topic-cancel').click();
    await open();await page.locator('#topic-cancel').click();assert.equal(await page.locator('#library-topic option').count(),3);
    await open(); await page.locator('#topic-name').fill('保存中防重复'); delayTopic=true; await submit.click();
    await page.getByText('正在保存…',{exact:true}).waitFor();
    assert.equal(await submit.isDisabled(),true); assert.equal(await page.locator('#topic-name').isDisabled(),true);
    assert.equal(await page.evaluate(()=>window.hasUnsavedChanges()),true);
    await page.screenshot({path:join(evidence,'after-saving.png')});
    await page.locator('#topic-form').evaluate(n=>{n.dispatchEvent(new Event('submit',{cancelable:true}));n.dispatchEvent(new Event('submit',{cancelable:true}));});
    await page.keyboard.press('Escape'); assert.ok(await page.locator('#topic-drawer').evaluate(n=>n.open));
    releaseTopic(); await page.waitForFunction(()=>!document.querySelector('#topic-drawer').open);
    await page.waitForFunction(()=>document.querySelectorAll('#library-topic option').length===4);
    assert.equal(await page.locator('#library-topic option').count(),4);
    await page.locator('#search').fill('missing search term');
    await page.getByText('没有找到匹配的笔记。请换个关键词或清除搜索。',{exact:true}).waitFor();
    const context=await page.locator('#items').innerText();
    await open();await page.locator('#topic-name').fill('导航保护');
    await page.locator('#choose').evaluate(n=>n.click());
    await page.getByRole('button',{name:'继续编辑',exact:true}).click();
    assert.equal(await page.locator('#search').inputValue(),'missing search term');
    await page.locator('#topic-cancel').click();await page.getByRole('button',{name:'放弃更改并离开',exact:true}).click();
    assert.equal(await page.locator('#items').innerText(),context);
    await page.locator('#search').fill('');
    await page.setViewportSize({width:1180,height:800});
    await page.locator('#library-topic').selectOption('');
    for(let i=0;i<65;i++) await writeFile(join(fixture.root,`page-${i}.md`),`# 上下文笔记 ${i}\n\n分页与滚动`);
    await page.locator('#library-refresh').click();
    await page.waitForFunction(()=>!document.querySelector('#library-refresh').disabled && !document.querySelector('#library-progress').textContent);
    await page.waitForFunction(()=>!document.querySelector('#library-next').disabled);
    await page.locator('#library-next').click(); await page.waitForFunction(()=>!document.querySelector('#library-previous').disabled);
    await page.locator('#items .card').last().focus();
    const browsing=await page.evaluate(()=>({scroll:document.querySelector('.collection').scrollTop,text:document.querySelector('#items').innerText,filter:document.querySelector('#library-topic').value}));
    await page.locator('#library-create-topic').evaluate(n=>{n.focus({preventScroll:true});n.click();}); await page.locator('#topic-name').fill('保持分页位置'); await submit.click(); await page.waitForFunction(()=>!document.querySelector('#topic-drawer').open);
    assert.deepEqual(await page.evaluate(()=>({scroll:document.querySelector('.collection').scrollTop,text:document.querySelector('#items').innerText,filter:document.querySelector('#library-topic').value})),browsing);
    assert.equal(await page.locator('#library-previous').isDisabled(),false);
    await open();await page.locator('#topic-name').fill('恢复的主题草稿');await page.reload();
    await page.locator('[data-view=notes]').click();await open(); assert.equal(await page.locator('#topic-name').inputValue(),'恢复的主题草稿');
    await page.locator('#topic-cancel').click();await page.getByRole('button',{name:'放弃更改并离开',exact:true}).click();
    const countBeforeRecovery=await page.locator('#library-topic option').count();
    await open(); await page.locator('#topic-name').fill('已提交待恢复'); let recoveryQueries=0; fixture.fail(cmd=>cmd==='actionQuery' && ++recoveryQueries===2); await submit.click();
    await page.getByText('主题版本已保存，恢复尚未完成。名称暂时锁定，请重试恢复。',{exact:true}).waitFor();
    assert.equal(await page.locator('#topic-name').isDisabled(),true);
    assert.equal(await submit.textContent(),'重试恢复');
    await page.screenshot({path:join(evidence,'after-recovery-pending.png')});
    await page.reload(); await page.getByRole('heading',{name:'当前重点',exact:true,level:2}).waitFor(); await page.locator('[data-view=notes]').click(); await open();
    assert.equal(await page.locator('#topic-name').inputValue(),'已提交待恢复'); assert.equal(await submit.textContent(),'重试恢复');
    await submit.click(); await page.waitForFunction(()=>!document.querySelector('#topic-drawer').open);
    assert.equal(await page.locator('#library-topic option').count(),countBeforeRecovery+1);
    assert.equal(await readFile(sourcePath,'utf8'),before);
    alternateFixture=await storageFixture();
    await page.locator('#choose').evaluate(n=>n.click());
    await page.waitForFunction(()=>document.querySelector('#library-topic').options.length===2);
    await open(); assert.equal(await page.locator('#topic-name').inputValue(),''); await page.locator('#topic-cancel').click();
    await verifyInterruptedCreation(page, alternateFixture, fixture);
    const quotaWorkspace = await storageFixture();
    try {
      activeFixture = quotaWorkspace;
      await verifyPrivateStorageRetry(page, quotaWorkspace);
    } finally { await quotaWorkspace.close(); }

  }
  assert.deepEqual(errors,[]);
  console.log('PASS topic drawer layout, invalid input, dirty guards, focus, failed write/retry, real persistence, rename/reopen, clean cancel, recovery and unchanged Markdown');
} finally { await browser.close(); await fixture.close(); if(alternateFixture)await alternateFixture.close(); }

async function verifyInterruptedCreation(page, workspace, otherWorkspace) {
  const name = page.locator('#topic-name');
  const submit = page.locator('#topic-drawer button[type=submit]');
  const filter = page.locator('#library-topic');
  const indexedTopics = async () => {
    const {workspaceId} = await workspace.adapter('workspace');
    return (await workspace.adapter('actionQuery', {workspaceId, entityType: 'topic'})).actions;
  };
  async function openLibrary() {
    await page.reload();
    await page.locator('.home-tools').waitFor();
    await page.locator('[data-view=notes]').click();
    await page.locator('#items [data-path]').first().waitFor();
    await page.waitForFunction(() => !document.querySelector('#library-progress').textContent);
  }
  async function classify(path, topic) {
    await page.locator(`#items [data-path="${path}"]`).click();
    await showReaderDetails(page);
    await page.locator('#note-info-open').click();
    await page.getByRole('checkbox', {name: topic, exact: true}).check();
    await closeNoteInfo(page);
    await page.locator('#back').click();
  }

  await writeFile(join(workspace.root, 'other.md'), '# Previously classified note');
  await openLibrary();
  await page.locator('#library-create-topic').click();
  await name.fill('Initial name');
  workspace.fail((cmd, args) => cmd === 'actionWrite' && args.path.startsWith('revisions/'));
  await submit.click();
  await page.getByRole('button', {name: '重试保存'}).waitFor();
  assert.equal(await name.inputValue(), 'Initial name');
  assert.equal(await name.isEditable(), true);
  assert.deepEqual(await indexedTopics(), []);
  const allRevisions = () => readdir(join(workspace.root, 'LocalNotesData', 'revisions'), {recursive: true});
  assert.equal((await allRevisions()).filter(path => path.endsWith('.json')).length, 0);

  // Restart in another Workspace while the original drawer has a pending attempt.
  activeFixture = otherWorkspace;
  await openLibrary();
  await page.locator('#library-create-topic').click();
  assert.equal(await name.inputValue(), '');
  assert.equal(await filter.getByRole('option', {name: 'Initial name', exact: true}).count(), 0);
  activeFixture = workspace;
  await openLibrary();
  await page.locator('#library-create-topic').click();
  assert.equal(await name.inputValue(), 'Initial name');
  await name.fill('Existing Topic');
  await submit.click();
  await page.locator('#topic-drawer').waitFor({state: 'hidden'});
  await classify('other.md', 'Existing Topic');
  const [existing] = await indexedTopics();
  assert.deepEqual(existing.sources.map(source => source.path), ['other.md']);

  await page.locator('#library-create-topic').click();
  await name.fill('Recovered Topic');
  rejectReceipt = true;
  await submit.click();
  await page.getByRole('button', {name: '重试保存'}).waitFor();
  const {entityId, revision} = interrupted;
  const data = join(workspace.root, 'LocalNotesData');
  const first = join(data, 'revisions', entityId, revision + '.json');
  assert.deepEqual(JSON.parse(await readFile(first, 'utf8')), interrupted);
  assert.deepEqual(await indexedTopics(), [existing]);
  // Its identity is already durable: receipt recovery still works at draft quota.
  await rejectAttemptDrafts(page);
  await submit.click();
  await page.locator('#topic-drawer').waitFor({state: 'hidden'});
  await openLibrary();
  const option = filter.getByRole('option', {name: 'Recovered Topic', exact: true});
  assert.equal(await option.count(), 1);
  assert.equal(await option.getAttribute('value'), entityId);
  assert.deepEqual((await readdir(join(data, 'topics'))).sort(), [existing.entityId, entityId].sort().map(id => id + '.json'));
  assert.deepEqual(await readdir(join(data, 'revisions', entityId)), [revision + '.json']);
  assert.deepEqual(JSON.parse(await readFile(join(data, 'topics', entityId + '.json'), 'utf8')), interrupted);

  await page.locator('#library-create-topic').click();
  await name.fill('  Recovered Topic  ');
  await submit.click();
  await page.getByRole('alert').filter({hasText: '同名主题'}).waitFor();
  await page.locator('#topic-cancel').click();
  await page.getByRole('button', {name: '放弃更改并离开'}).click();
  await classify('reference.md', 'Recovered Topic');
  await openLibrary();
  for (const [id, path] of [[entityId, 'reference.md'], [existing.entityId, 'other.md']]) {
    await filter.selectOption(id);
    await page.locator(`#items [data-path="${path}"]`).waitFor();
    assert.deepEqual(await page.locator('#items [data-path]').evaluateAll(rows => rows.map(row => row.dataset.path)), [path]);
  }
  const records = await indexedTopics();
  assert.equal(records.length, 2);
  assert.deepEqual(records.find(record => record.entityId === existing.entityId), existing);
  assert.deepEqual(records.find(record => record.entityId === entityId).sources.map(source => source.path), ['reference.md']);
  console.log('PASS Topic creation retry', {workspace: interrupted.workspaceId, entityId, revision, options: 1,
    recoveredNote: 'reference.md', existingId: existing.entityId, existingNote: 'other.md'});
}

async function rejectAttemptDrafts(page) {
  await page.evaluate(() => {
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value) {
      if (key.startsWith('topic-draft:') && JSON.parse(value).attempt) throw new DOMException('Quota exceeded', 'QuotaExceededError');
      return setItem.call(this, key, value);
    };
    window.restoreDraftStorage = () => { Storage.prototype.setItem = setItem; };
  });
}

async function verifyPrivateStorageRetry(page, workspace) {
  await page.reload();
  await page.locator('.home-tools').waitFor();
  await page.locator('[data-view=notes]').click();
  await page.locator('#items [data-path="reference.md"]').waitFor();
  await page.locator('#library-create-topic').click();
  const input = page.locator('#topic-name');
  const submit = page.locator('#topic-drawer button[type=submit]');
  await input.fill('Private storage retry');
  await rejectAttemptDrafts(page);
  const revisions = join(workspace.root, 'LocalNotesData', 'revisions');
  for (let click = 0; click < 2; click++) {
    await submit.click();
    await page.locator('#topic-error').getByText(/本机草稿空间/).waitFor();
    assert.equal(await input.inputValue(), 'Private storage retry');
    assert.equal(await input.isEditable(), true);
    assert.deepEqual(await readdir(revisions), []);
  }
  await page.evaluate(() => window.restoreDraftStorage());
  await page.reload();
  await page.locator('.home-tools').waitFor();
  await page.locator('[data-view=notes]').click();
  await page.locator('#items [data-path="reference.md"]').waitFor();
  await page.locator('#library-create-topic').click();
  assert.equal(await input.inputValue(), 'Private storage retry');
  await submit.click();
  await page.locator('#topic-drawer').waitFor({state: 'hidden'});
  await page.reload();
  await page.locator('.home-tools').waitFor();
  await page.locator('[data-view=notes]').click();
  await page.locator('#items [data-path="reference.md"]').waitFor();
  const ids = await readdir(revisions);
  assert.equal(ids.length, 1);
  const [id] = ids;
  assert.equal((await readdir(join(revisions, id))).length, 1);
  assert.equal(await page.locator('#library-topic').getByRole('option', {name: 'Private storage retry'}).getAttribute('value'), id);
  console.log('PASS private storage refused two attempts: zero revisions; after storage returned: one revision and option', id);
}
