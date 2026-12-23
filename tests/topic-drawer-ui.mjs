import {openFullWorkspace} from './packaged-page.js';
import {openToday} from './note-preview.js';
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
  await openFullWorkspace(page);
  await page.getByRole('heading',{name:'今天',exact:true,level:2}).waitFor();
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
    await open(); await page.locator('#topic-name').fill('已提交待恢复'); fixture.fail(cmd=>cmd==='actionQuery'); await submit.click();
    await page.getByText('主题版本已保存，恢复尚未完成。名称暂时锁定，请重试恢复。',{exact:true}).waitFor();
    assert.equal(await page.locator('#topic-name').isDisabled(),true);
    assert.equal(await submit.textContent(),'重试恢复');
    await page.screenshot({path:join(evidence,'after-recovery-pending.png')});
    await page.reload(); await page.getByRole('heading',{name:'今天',exact:true,level:2}).waitFor(); await page.locator('[data-view=notes]').click(); await open();
    assert.equal(await page.locator('#topic-name').inputValue(),'已提交待恢复'); assert.equal(await submit.textContent(),'重试恢复');
    await submit.click(); await page.waitForFunction(()=>!document.querySelector('#topic-drawer').open);
    assert.equal(await page.locator('#library-topic option').count(),countBeforeRecovery+1);
    assert.equal(await readFile(sourcePath,'utf8'),before);
    alternateFixture=await storageFixture();
    await page.locator('#choose').evaluate(n=>n.click());
    await page.waitForFunction(()=>document.querySelector('#library-topic').options.length===2);
    await open(); assert.equal(await page.locator('#topic-name').inputValue(),''); await page.locator('#topic-cancel').click();
    const cleanupWorkspace = await storageFixture();
    try {
      activeFixture = cleanupWorkspace;
      await failTopicDraftRemoval(page, cleanupWorkspace);
      await verifyCompletedCreation(page, cleanupWorkspace);
      await verifyPendingClassification(page, cleanupWorkspace);
      await verifyWorkspaceSwitch(page, cleanupWorkspace);
    } finally { await cleanupWorkspace.close(); }
    activeFixture = alternateFixture;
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

async function reopenLibrary(page) {
  await page.reload();
  await openToday(page);
  await page.locator('[data-view=notes]').click();
  await page.locator('#items [data-path]').first().waitFor();
  await page.waitForFunction(() => !document.querySelector('#library-progress').textContent);
}

async function indexedTopics(workspace) {
  const {workspaceId} = await workspace.adapter('workspace');
  return (await workspace.adapter('actionQuery', {workspaceId, entityType: 'topic'})).actions;
}

async function openNoteInfo(page, path) {
  await page.locator(`#items [data-path="${path}"]`).click();
  await showReaderDetails(page);
  await page.locator('#note-info-open').click();
}

async function classify(page, path, topic) {
  await openNoteInfo(page, path);
  await page.getByRole('checkbox', {name: topic, exact: true}).check();
  await closeNoteInfo(page);
  await page.locator('#back').click();
}

async function verifyInterruptedCreation(page, workspace, otherWorkspace) {
  const name = page.locator('#topic-name');
  const submit = page.locator('#topic-drawer button[type=submit]');
  const filter = page.locator('#library-topic');
  await writeFile(join(workspace.root, 'other.md'), '# Previously classified note');
  await reopenLibrary(page);
  await page.locator('#library-create-topic').click();
  await name.fill('Initial name');
  workspace.fail((cmd, args) => cmd === 'actionWrite' && args.path.startsWith('revisions/'));
  await submit.click();
  await page.getByRole('button', {name: '重试保存'}).waitFor();
  assert.equal(await name.inputValue(), 'Initial name');
  assert.equal(await name.isEditable(), true);
  assert.deepEqual(await indexedTopics(workspace), []);
  const allRevisions = () => readdir(join(workspace.root, 'LocalNotesData', 'revisions'), {recursive: true});
  assert.equal((await allRevisions()).filter(path => path.endsWith('.json')).length, 0);

  // Restart in another Workspace while the original drawer has a pending attempt.
  activeFixture = otherWorkspace;
  await reopenLibrary(page);
  await page.locator('#library-create-topic').click();
  assert.equal(await name.inputValue(), '');
  assert.equal(await filter.getByRole('option', {name: 'Initial name', exact: true}).count(), 0);
  activeFixture = workspace;
  await reopenLibrary(page);
  await page.locator('#library-create-topic').click();
  await name.waitFor();
  assert.equal(await name.inputValue(), 'Initial name');
  await name.fill('Existing Topic');
  await submit.click();
  await page.locator('#topic-drawer').waitFor({state: 'hidden'});
  await classify(page, 'other.md', 'Existing Topic');
  const [existing] = await indexedTopics(workspace);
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
  assert.deepEqual(await indexedTopics(workspace), [existing]);
  // Its identity is already durable: receipt recovery still works at draft quota.
  await rejectAttemptDrafts(page);
  await submit.click();
  await page.locator('#topic-drawer').waitFor({state: 'hidden'});
  await reopenLibrary(page);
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
  await classify(page, 'reference.md', 'Recovered Topic');
  await reopenLibrary(page);
  for (const [id, path] of [[entityId, 'reference.md'], [existing.entityId, 'other.md']]) {
    await filter.selectOption(id);
    await page.waitForFunction(() => document.querySelectorAll('#items [data-path]').length === 1);
    await page.locator(`#items [data-path="${path}"]`).waitFor();
    assert.deepEqual(await page.locator('#items [data-path]').evaluateAll(rows => rows.map(row => row.dataset.path)), [path]);
  }
  const records = await indexedTopics(workspace);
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
  await reopenLibrary(page);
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
  await reopenLibrary(page);
  await page.locator('#library-create-topic').click();
  assert.equal(await input.inputValue(), 'Private storage retry');
  await submit.click();
  await page.locator('#topic-drawer').waitFor({state: 'hidden'});
  await reopenLibrary(page);
  const ids = await readdir(revisions);
  assert.equal(ids.length, 1);
  const [id] = ids;
  assert.equal((await readdir(join(revisions, id))).length, 1);
  assert.equal(await page.locator('#library-topic').getByRole('option', {name: 'Private storage retry'}).getAttribute('value'), id);
  console.log('PASS private storage refused two attempts: zero revisions; after storage returned: one revision and option', id);
}

async function failTopicDraftRemoval(page, workspace) {
  const {workspaceId} = await workspace.adapter('workspace');
  await page.addInitScript(draftKeys => {
    const remove = Storage.prototype.removeItem;
    Storage.prototype.removeItem = function(key) {
      if (draftKeys.includes(key)) throw new DOMException('Draft removal failed', 'SecurityError');
      return remove.call(this, key);
    };
  }, [`topic-draft:${workspaceId}:new`, `topic-draft:${workspaceId}:note:reference.md`]);
}

async function verifyCompletedCreation(page, workspace) {
  const {workspaceId} = await workspace.adapter('workspace');
  const name = page.locator('#topic-name');
  const submit = page.locator('#topic-drawer button[type=submit]');
  const create = page.locator('#library-create-topic');
  const filter = page.locator('#library-topic');
  async function openNew(expected) {
    await create.click();
    await name.waitFor();
    assert.equal(await name.inputValue(), expected);
  }
  async function save(title) {
    await name.fill(title);
    await submit.click();
    await page.locator('#topic-drawer').waitFor({state: 'hidden'});
  }

  await reopenLibrary(page);
  await openNew('');
  await save('Alpha');
  const [created] = await indexedTopics(workspace);
  assert.equal(created.description, 'Alpha');
  await reopenLibrary(page);
  await openNew('');
  await page.screenshot({path: join(evidence, 'after-cleanup-failure.png')});
  assert.equal(await submit.textContent(), '创建');
  await page.locator('#topic-cancel').click();
  await classify(page, 'reference.md', 'Alpha');
  const [alpha] = await indexedTopics(workspace);
  assert.equal(alpha.entityId, created.entityId);
  assert.deepEqual(alpha.sources.map(source => source.path), ['reference.md']);

  // The creation revision remains proof of success after a classification changes the head.
  await reopenLibrary(page);
  await openNew('');
  await save('Beta');
  await reopenLibrary(page);
  const saved = await indexedTopics(workspace);
  assert.equal(saved.length, 2);
  assert.deepEqual(saved.find(topic => topic.entityId === alpha.entityId), alpha);
  const beta = saved.find(topic => topic.description === 'Beta');
  assert.notEqual(beta.entityId, alpha.entityId);
  assert.deepEqual(beta.sources, []);
  const data = join(workspace.root, 'LocalNotesData');
  const current = async id => JSON.parse(await readFile(join(data, 'topics', id + '.json'), 'utf8'));
  assert.deepEqual(await current(alpha.entityId), alpha);
  assert.deepEqual(await current(beta.entityId), beta);
  await openNew('');
  await page.locator('#topic-cancel').click();
  await filter.selectOption(alpha.entityId);
  await page.locator('#items [data-path="reference.md"]').waitFor();
  await page.locator('#library-rename-topic').click();
  assert.equal(await name.inputValue(), 'Alpha');
  await save('Renamed Alpha');
  await reopenLibrary(page);
  const renamed = await current(alpha.entityId);
  assert.equal(renamed.description, 'Renamed Alpha');
  assert.deepEqual(renamed.sources, alpha.sources);
  assert.deepEqual(await current(beta.entityId), beta);
  console.log('PASS cleanup and explicit rename', {workspaceId, alpha: alpha.entityId, beta: beta.entityId, sources: renamed.sources});

  const failVerification = () => workspace.fail((cmd, args) => cmd === 'actionFiles' && args.entityType === 'topic');
  // A transient verification failure keeps the attempted input. Later edits must survive another restart.
  failVerification();
  await openNew('Beta');
  await name.fill('Gamma');
  await reopenLibrary(page);
  await openNew('Gamma');
  await submit.click();
  await page.locator('#topic-drawer').waitFor({state: 'hidden'});
  await reopenLibrary(page);
  assert.deepEqual(await current(beta.entityId), beta);
  assert.deepEqual((await indexedTopics(workspace)).map(topic => topic.description).sort(), ['Beta', 'Gamma', 'Renamed Alpha']);
  console.log('PASS newer input survived a failed read and restart without renaming Beta');

  // Saving a different name immediately after an uncertain read needs the same protection.
  failVerification();
  await openNew('Gamma');
  await name.fill('Delta');
  failVerification();
  await submit.click();
  await page.locator('#topic-error[data-state=failed]').waitFor();
  assert.equal(await name.inputValue(), 'Delta');
  await save('Delta');
  await reopenLibrary(page);
  const final = await indexedTopics(workspace);
  assert.deepEqual(final.map(topic => topic.description).sort(), ['Beta', 'Delta', 'Gamma', 'Renamed Alpha']);
  console.log('PASS uncertain verification and retry', final.map(topic => [topic.description, topic.entityId]));
}

async function verifyPendingClassification(page, workspace) {
  const name = page.locator('#topic-name');
  const submit = page.locator('#topic-drawer button[type=submit]');
  async function reopenNoteInfo() {
    await reopenLibrary(page);
    await openNoteInfo(page, 'reference.md');
    await page.locator('#note-create-topic').waitFor();
  }
  async function openFromNote() {
    await reopenNoteInfo();
    await page.locator('#note-create-topic').click();
    await name.waitFor();
  }
  await openFromNote();
  await name.fill('Linked');
  workspace.fail(cmd => cmd === 'referenceTags');
  await submit.click();
  await page.getByRole('button', {name: '重试恢复'}).waitFor();
  const linked = (await indexedTopics(workspace)).find(record => record.description === 'Linked');
  await openFromNote();
  assert.equal(await name.inputValue(), 'Linked');
  assert.equal(await name.isDisabled(), true);
  assert.equal(await submit.textContent(), '重试恢复');
  // Before #176 a pending repair held only the retry record and the original input.
  await page.evaluate(key => {
    const {name, previous, retry} = JSON.parse(localStorage.getItem(key));
    localStorage.setItem(key, JSON.stringify({name, previous, retry}));
  }, `topic-draft:${linked.workspaceId}:note:reference.md`);
  await openFromNote();
  assert.equal(await name.inputValue(), 'Linked');
  assert.equal(await submit.textContent(), '重试恢复');
  await submit.click();
  await page.locator('#note-info-drawer[open]').waitFor();
  assert.ok(await page.getByRole('checkbox', {name: 'Linked', exact: true}).isChecked());
  await openFromNote();
  assert.equal(await name.inputValue(), '');
  assert.deepEqual((await indexedTopics(workspace)).filter(record => record.description === 'Linked'), [linked]);
  assert.deepEqual(await readdir(join(workspace.root, 'LocalNotesData', 'revisions', linked.entityId)), [linked.revision + '.json']);
  console.log('PASS pending classification repaired once', {entityId: linked.entityId, revision: linked.revision});

  // Returning to the Library while the private creation is being verified cancels this opening.
  await reopenNoteInfo();
  await holdTopicVerification(page);
  await page.locator('#note-create-topic').click();
  await page.waitForFunction(() => Boolean(window.releaseVerification));
  await page.locator('#back').click();
  await page.locator('#editor').waitFor({state: 'hidden'});
  await page.evaluate(() => window.releaseVerification());
  const reopened = await page.locator('#topic-drawer').isVisible();
  console.log('Topic drawer visible after leaving Note during verification', reopened);
  assert.equal(reopened, false);
}

async function holdTopicVerification(page) {
  await page.evaluate(() => {
    window.releaseVerification = null;
    const request = window.NotesNative.request;
    window.NotesNative.request = async message => {
      const call = JSON.parse(message);
      if (call.cmd !== 'actionFiles' || call.entityType !== 'topic') return request(message);
      window.NotesNative.request = request;
      const result = await window.bridge(call);
      window.releaseVerification = () => window.nativeReply(call.id, result);
    };
  });
}

async function verifyWorkspaceSwitch(page, workspace) {
  const create = page.locator('#library-create-topic');
  const name = page.locator('#topic-name');
  await reopenLibrary(page);
  workspace.fail((cmd, args) => cmd === 'actionFiles' && args.entityType === 'topic');
  await create.click();
  await name.fill('Private edit in A');
  await reopenLibrary(page);
  await holdTopicVerification(page);
  await create.click();
  await page.waitForFunction(() => Boolean(window.releaseVerification));
  // The host can deliver an old-root read while the folder picker is open.
  await page.evaluate(() => {
    const request = window.NotesNative.request;
    window.NotesNative.request = message => {
      if (JSON.parse(message).cmd !== 'choose') return request(message);
      window.finishChoice = () => request(message);
    };
  });
  await page.locator('.directory-details summary').click();
  await page.locator('#choose').click();
  await page.waitForFunction(() => Boolean(window.finishChoice));
  await page.evaluate(() => window.releaseVerification());
  await page.evaluate(() => window.finishChoice());
  await page.waitForFunction(() => document.querySelector('#library-topic').options.length === 2);
  assert.equal(await page.locator('#topic-drawer').isVisible(), false);
  await create.click();
  await name.waitFor();
  assert.equal(await name.inputValue(), '');
  activeFixture = workspace;
  await reopenLibrary(page);
  await create.click();
  await name.waitFor();
  assert.equal(await name.inputValue(), 'Private edit in A');
  console.log('PASS delayed verification stayed in the originating Workspace during folder selection');
}
