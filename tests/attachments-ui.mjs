import {openFullWorkspace} from './packaged-page.js';
// A browser controls delayed receipts and the actual selection. Native paste
// and drag delivery are exercised separately in the isolated Mac package.
import assert from 'node:assert/strict';
import {mkdir, readFile, writeFile, unlink, readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {chromium} from 'playwright';
import {storageFixture} from './action-adapter.js';
import {safePath} from '../web/core.js';

const evidence = process.env.ATTACHMENT_EVIDENCE_DIR || 'build/validation/attachments';
const assets = 'build/web';
const browser = await chromium.launch({headless:true, executablePath:process.env.CHROME_PATH});
const fixture = await storageFixture();
const {workspaceId} = await fixture.adapter('workspace');
const errors = [];
try {
  await mkdir(evidence, {recursive:true});
  const page = await browser.newPage({viewport:{width:1180,height:800}, deviceScaleFactor:2});
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  const source = join(fixture.root, 'reference.md'), directory = join(fixture.root, 'Attachments');
  const original = '# 附件测试\n\n保留这段文字。\n\n[网页](https://example.org/)';
  await writeFile(source, original);
  let hold, failSave = false;
  await page.exposeFunction('bridge', async request => {
    try {
      if (request.cmd === 'save' && failSave) throw Error('Injected save failure');
      if (request.cmd === 'attachmentImport' && hold) {
        hold.started.resolve();
        await hold.release.promise;
      }
      if (!['read','save'].includes(request.cmd)) return await fixture.adapter(request.cmd, request);
      if (!safePath(request.path) || request.workspaceId !== workspaceId) throw Error('Invalid note');
      const path = join(fixture.root, request.path);
      const text = await readFile(path, 'utf8');
      if (request.cmd === 'read') return {text};
      if (text !== request.expected) throw Error('CONFLICT');
      await writeFile(path, request.text);
      return {};
    } catch (error) { return {error:error.message}; }
  });
  await page.addInitScript(() => {
    window.NotesNative = {request:async message => {
      const req = JSON.parse(message);
      if (req.cmd === 'leaveResult') {
        (window.leaveResults ||= []).push([req.token, req.allowed]);
        window.nativeReply(req.id, {});
      } else window.nativeReply(req.id, await window.bridge(req));
    }};
  });
  const manifest = JSON.parse(await readFile(join(assets, 'asset-manifest.json'), 'utf8'));
  await page.route('https://notes.test/**', async route => {
    const name = new URL(route.request().url()).pathname.slice(1) || 'index.html';
    if (!Object.hasOwn(manifest,name)) return route.abort();
    await route.fulfill({body:await readFile(join(assets,name)), contentType:manifest[name]});
  });
  const open = async () => {
    await openFullWorkspace(page);
    await page.locator('[data-view=notes]').click();
    await page.locator('#items [data-path="reference.md"]').click();
    await page.locator('#reading').waitFor();
  };
  await open();
  const screenshot = await page.screenshot();
  await page.locator('#mode').click();
  const body = page.locator('#body'), initial = await body.inputValue();
  const paste = () => body.evaluate((node, base64) => {
    const data = new DataTransfer();
    data.items.add(new File([Uint8Array.from(atob(base64), c=>c.charCodeAt(0))], '截图.png', {type:'image/png'}));
    node.focus();
    node.setSelectionRange(8,8);
    return !node.dispatchEvent(new ClipboardEvent('paste', {clipboardData:data, bubbles:true, cancelable:true}));
  }, screenshot.toString('base64'));
  const receipt = page.locator('.attachment-status');
  await body.evaluate(node => {
    const data = new DataTransfer();
    data.items.add(new File([], 'empty.png', {type:'image/png'}));
    node.dispatchEvent(new ClipboardEvent('paste', {clipboardData:data, bubbles:true, cancelable:true}));
  });
  await receipt.locator('details').waitFor({state:'attached'});
  assert.equal(await receipt.getAttribute('data-state'), 'failed');
  assert.equal(await receipt.locator('button').count(), 0, 'an unreadable file must be supplied again');
  assert.equal(await receipt.locator('pre').isVisible(), false);
  await writeFile(directory, 'unwritable');
  assert.ok(await paste());
  const retry = page.getByRole('button', {name:'重试插入'});
  await retry.waitFor();
  assert.equal(await page.locator('#save-state').isVisible(), false);
  assert.equal(await receipt.getAttribute('data-state'), 'failed');
  assert.equal(await receipt.locator('pre').isVisible(), false);
  await receipt.locator('summary').click();
  assert.match(await receipt.locator('pre').innerText(), /附件目录/);
  await receipt.locator('summary').click();
  assert.equal(await body.inputValue(), initial);
  assert.equal(await readFile(source,'utf8'),original);
  assert.equal(await page.locator('#attachment-preview').count(),0);
  await page.screenshot({path:join(evidence,'failed-copy.png')});
  await unlink(directory);
  await retry.click();
  await page.waitForFunction(() => document.querySelector('#attachment-preview img')?.naturalWidth > 0);
  await page.waitForFunction(() => document.querySelector('#save-state').textContent.includes('已保存到本地'));
  const [file] = await readdir(directory);
  const inserted = initial.slice(0,8) + '![截图.png](Attachments/'+file+')' + initial.slice(8);
  assert.equal(await body.inputValue(),inserted);
  assert.deepEqual(await readFile(join(directory,file)),screenshot);
  hold = {started:Promise.withResolvers(), release:Promise.withResolvers()};
  assert.ok(await paste());
  await hold.started.promise;
  await body.evaluate(node => node.setSelectionRange(0,0));
  await body.pressSequentially('!');
  const edited = await body.inputValue();
  assert.equal(edited, '!' + inserted);
  hold.release.resolve();
  await retry.waitFor();
  assert.equal(await body.inputValue(),edited);
  assert.equal(edited.split('Attachments/').length,2);
  await page.waitForFunction(() => document.querySelector('#save-state').textContent.includes('已保存到本地'));
  assert.equal(await readFile(source,'utf8'),'# 附件测试\n\n'+edited);
  await open();
  await page.waitForFunction(() => document.querySelector('#reading img')?.naturalWidth > 0);
  assert.equal(await page.locator('#reading a').getAttribute('href'),'https://example.org/');
  await page.screenshot({path:join(evidence,'reopened.png')});
  // Reopening the same Note reuses the previous HTML. The new read must
  // happen once the editor is visible, even without a full document reload.
  await page.locator('#back').click();
  await page.locator('#editor').waitFor({state:'hidden'});
  await page.locator('#items [data-path="reference.md"]').click();
  await page.locator('#reading').waitFor();
  await page.waitForFunction(() => document.querySelector('#reading img')?.naturalWidth > 0 ||
    document.querySelector('#reading').textContent.includes('图片不可用'));
  await page.screenshot({path:join(evidence,'same-note.png')});
  assert.ok(await page.locator('#reading img').count(), 'reopening the same Note displays the stored image');
  // A clean Note is safe to close. A new file import must hold the same
  // leave request until its Markdown insertion has been decided.
  assert.equal(await page.evaluate(() => window.hasUnsavedChanges()), false);
  await page.evaluate(() => window.requestNativeLeave('clean'));
  await page.waitForFunction(() => window.leaveResults?.length === 1);
  assert.deepEqual(await page.evaluate(() => window.leaveResults), [['clean', true]]);
  await page.locator('#mode').click();
  hold = {started:Promise.withResolvers(), release:Promise.withResolvers()};
  assert.ok(await paste());
  await hold.started.promise;
  assert.equal(await page.evaluate(() => window.hasUnsavedChanges()), true);
  await page.evaluate(() => window.requestNativeLeave('copy'));
  assert.equal(await page.evaluate(async () => (await import('/presentation.js')).taskLeavePending()), true);
  assert.equal(await page.locator('#task-leave-decision').count(), 0);
  assert.deepEqual(await page.evaluate(() => window.leaveResults), [['clean', true]]);
  hold.release.resolve();
  const decision = page.locator('#task-leave-decision');
  await decision.waitFor();
  const draft = await body.inputValue(), disk = '# 附件测试\n\n' + edited;
  assert.equal(draft.split('Attachments/').length, 3);
  failSave = true;
  await decision.getByRole('button', {name:'保存并离开'}).click();
  await decision.getByRole('alert').filter({hasText:'保存尚未完成'}).waitFor();
  await decision.getByRole('button', {name:'继续编辑'}).click();
  await page.waitForFunction(() => window.leaveResults.length === 2);
  assert.deepEqual(await page.evaluate(() => window.leaveResults), [['clean', true], ['copy', false]]);
  assert.equal(await readFile(source, 'utf8'), disk);
  assert.equal(await body.inputValue(), draft);
  assert.equal(await page.evaluate(() => window.hasUnsavedChanges()), true);
  failSave = false;
  await page.reload();
  await page.locator('[data-view=notes]').click();
  await page.locator('#items [data-path="reference.md"]').click();
  await body.waitFor();
  assert.equal(await body.inputValue(), draft);
  await page.locator('#note-save').click();
  await page.waitForFunction(() => !window.hasUnsavedChanges());
  assert.equal(await readFile(source,'utf8'), '# 附件测试\n\n' + draft);
  // Overflow the preview rail and reach both edges by keyboard.
  await body.fill(draft + ('\n![截图.png](Attachments/' + file + ')').repeat(5));
  await page.waitForFunction(() => {
    const rail = document.querySelector('#attachment-preview');
    return rail.scrollWidth > rail.clientWidth && [...rail.querySelectorAll('img')].filter(i => i.naturalWidth).length === 7;
  });
  for (const [edge, field, key] of [['first','#title','Tab'], ['last','#body','Shift+Tab']]) {
    await page.locator(field).press(key);
    const focused = page.locator('#attachment-preview button:' + edge + '-child:focus-visible');
    await focused.waitFor();
    assert.ok(await focused.evaluate(node => {
      const style = getComputedStyle(node), rect = node.getBoundingClientRect(), rail = node.parentElement.getBoundingClientRect();
      return style.outlineStyle === 'solid' && parseFloat(style.outlineWidth) === 3 && parseFloat(style.outlineOffset) <= -3
        && rect.left >= rail.left - 1 && rect.right <= rail.right + 1
        && rect.top >= document.querySelector('.reader-header').getBoundingClientRect().bottom && rect.bottom <= innerHeight;
    }), edge + ' preview has a visible inset focus ring');
    await page.screenshot({path:join(evidence,'focus-' + edge + '.png')});
  }
  console.log('PASS same-Note reopen, error diagnostics, first and last preview focus');
  console.log('PASS clean leave, pending import held, failed save blocked leave, draft recovered on reload and retry');
  assert.deepEqual(errors, []);
  console.log('PASS failed copy, retry with original bytes, selection change during import, save and image reload');
} finally {
  await browser.close();
  await fixture.close();
}
