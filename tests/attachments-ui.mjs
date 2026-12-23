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
  let hold;
  await page.exposeFunction('bridge', async request => {
    try {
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
      window.nativeReply(req.id, await window.bridge(req));
    }};
  });
  const manifest = JSON.parse(await readFile(join(assets, 'asset-manifest.json'), 'utf8'));
  await page.route('https://notes.test/**', async route => {
    const name = new URL(route.request().url()).pathname.slice(1) || 'index.html';
    if (!Object.hasOwn(manifest,name)) return route.abort();
    await route.fulfill({body:await readFile(join(assets,name)), contentType:manifest[name]});
  });
  const open = async () => {
    await page.goto('https://notes.test/');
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
  await writeFile(directory, 'unwritable');
  assert.ok(await paste());
  const retry = page.getByRole('button', {name:'重试插入'});
  await retry.waitFor();
  assert.equal(await page.locator('#save-state').isVisible(), false);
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
  assert.deepEqual(errors, []);
  console.log('PASS failed copy, retry with original bytes, selection change during import, save and image reload');
} finally {
  await browser.close();
  await fixture.close();
}
