import {openFullWorkspace} from './packaged-page.js';
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join, relative} from 'node:path';
import {chromium} from 'playwright';
import {safePath} from '../web/core.js';
import {documentFixture, screenshot} from './capture-fixtures.js';
import {storageFixture} from './action-adapter.js';

const assets = 'build/web';
const manifest = JSON.parse(await readFile(join(assets, 'asset-manifest.json'), 'utf8'));
const evidence = process.env.CAPTURE_EVIDENCE_DIR || 'build/validation/temporary-capture';
await mkdir(evidence, {recursive:true});
const profile = await mkdtemp(join(tmpdir(), 'capture-profile-'));
const first = await storageFixture(), other = await storageFixture();
let workspace = first, context, panel, token = 0;
const events = [], errors = [];
const directory = join(first.root, 'Notes');
const files = () => readdir(directory).catch(error => {
  if (error.code === 'ENOENT') return [];
  throw error;
});

// The host owns presentation and handoff. Use the Swift workspace/index and
// the same exclusive Markdown creation contract as the Mac storage queue.
async function bridge(request) {
  try {
    const {cmd, path, workspaceId} = request;
    if (cmd === 'captureSaved' || cmd === 'hideCapture') { events.push(request); return {}; }
    if (cmd === 'takeCapture') {
      if (!await release()) throw Error('Panel busy');
      return {};
    }
    if (cmd !== 'create' && cmd !== 'read') return await workspace.adapter(cmd, request);
    assert.equal(workspaceId, (await workspace.adapter('workspace')).workspaceId);
    assert.ok(safePath(path));
    const target = join(workspace.root, path);
    if (cmd === 'read') return {text:await readFile(target, 'utf8')};
    await mkdir(dirname(target), {recursive:true});
    await writeFile(target, request.text, {flag:'wx'});
    return {};
  } catch (error) { return {error:error.message, code:error.code}; }
}

async function restart() {
  await context?.close();
  context = await chromium.launchPersistentContext(profile, {
    headless:true, executablePath:process.env.CHROME_PATH, viewport:{width:520,height:480},
    deviceScaleFactor:2, locale:'zh-CN'
  });
  context.setDefaultTimeout(6000);
  await context.route('https://notes.test/**', async route => {
    const name = new URL(route.request().url()).pathname.slice(1) || 'index.html';
    if (!Object.hasOwn(manifest, name)) return route.abort();
    await route.fulfill({body:await readFile(join(assets, name)), contentType:manifest[name]});
  });
  await context.exposeFunction('bridge', bridge);
  await context.addInitScript(() => {
    window.webkit = {messageHandlers:{notes:{postMessage:async message => {
      const request = JSON.parse(message);
      const reply = await window.bridge(request);
      if (window.loseReceipt && ['create','captureCreate'].includes(request.cmd) && !reply.error) {
        window.loseReceipt = false;
        window.failRead = true;
        return window.nativeReply(request.id, {error:'Lost receipt'});
      }
      if (window.failRead && request.cmd === 'read') {
        window.failRead = false;
        return window.nativeReply(request.id, {error:'Read unavailable'});
      }
      if ((['create', 'captureCreate'].includes(request.cmd) && window.holdCreate) ||
          (request.cmd === 'captureStage' && window.holdStage)) {
        window.delayed = [request.id, reply];
        return;
      }
      window.nativeReply(request.id, reply);
    }}}};
  });
  context.on('weberror', error => errors.push(error.error().message));
  panel = await context.newPage();
  await panel.goto('https://notes.test/capture.html');
}
const title = () => panel.locator('#capture-title');
const body = () => panel.locator('#capture-body');
const path = () => panel.locator('#capture-path').inputValue();
const button = name => panel.getByRole('button', {name, exact:true});
const release = () => panel.evaluate(() => window.releaseCapture());
const shot = name => panel.screenshot({path:join(evidence, name + '.png')});
async function present(expected) {
  assert.equal(await panel.evaluate(token => window.presentCapture(token), String(++token)), true);
  assert.equal(await panel.evaluate(() => document.activeElement.id), 'capture-body');
  assert.equal(await body().inputValue(), expected);
}
async function save() {
  const target = await path();
  await body().press('Meta+Enter');
  await body().waitFor({state:'detached'});
  await panel.waitForFunction(() => !document.querySelector('button[type=submit]').disabled);
  assert.equal(events.at(-1).cmd, 'captureSaved');
  assert.equal(events.at(-1).path, target);
  assert.equal(events.at(-1).token, String(token));
  assert.equal(events.at(-1).dismiss, true);
}
async function snapshot(root) {
  const entries = await readdir(root, {recursive:true, withFileTypes:true});
  return Promise.all(entries.map(async entry => {
    const path = join(entry.parentPath, entry.name);
    return [relative(root, path), entry.isFile() ? await readFile(path) : null];
  }));
}

async function insert(field, file, kind) {
  await field.evaluate((element, {kind, name, type, base64}) => {
    const data = new DataTransfer();
    data.items.add(new File([Uint8Array.from(atob(base64), char => char.charCodeAt(0))], name, {type}));
    const options = {bubbles:true, cancelable:true};
    element.dispatchEvent(kind === 'paste'
      ? new ClipboardEvent('paste', {...options, clipboardData:data})
      : new DragEvent('drop', {...options, dataTransfer:data}));
  }, {kind, name:file.name, type:file.type, base64:file.bytes.toString('base64')});
}

// Use the same persistent Chromium profile and Swift storage as the text
// journey. Clipboard and drag events here do not access the system clipboard.
async function exerciseAttachments(firstDraft) {
  const before = await snapshot(other.root);
  const pdf = documentFixture();
  const external = join(dirname(other.root), pdf.name);
  await writeFile(external, pdf.bytes);
  await body().fill('');
  await insert(body(), {...screenshot, bytes:Buffer.alloc(0)}, 'paste');
  const receipt = panel.locator('#note-task-status');
  await receipt.locator('details').waitFor({state:'attached'});
  assert.equal(await receipt.getAttribute('data-state'), 'failed');
  assert.equal(await receipt.locator('pre').isVisible(), false);
  assert.equal(await button('重试插入').count(), 0);
  other.fail(cmd => cmd === 'captureStage');
  await insert(body(), screenshot, 'paste');
  await button('重试插入').waitFor();
  assert.equal(await receipt.getAttribute('data-state'), 'failed');
  assert.equal(await receipt.locator('pre').isVisible(), false);
  assert.match(await receipt.locator('pre').textContent(), /Injected storage failure/);
  assert.equal(await body().inputValue(), '');
  assert.deepEqual(await snapshot(other.root), before);
  await button('重试插入').click();
  await panel.locator('.capture-previews img').waitFor();
  const original = await body().inputValue(), a = await path();
  assert.match(original, /^!\[.*\]\(\.\.\/Attachments\/[0-9a-f]{64}\.png\)$/);
  await button('另记一条').click();
  const b = await path();
  await panel.evaluate(() => { window.holdStage = true; });
  await insert(body(), {...pdf, bytes:await readFile(external)}, 'drop');
  await panel.waitForFunction(() => window.delayed);
  assert.equal(await release(), false);
  assert.equal(await button('放弃这条').isDisabled(), true);
  await body().press('Meta+Enter');
  await body().press('Escape');
  await writeFile(external, 'changed');
  await present('');
  assert.equal(await path(), b);
  await panel.evaluate(() => window.nativeReply(...window.delayed));
  await panel.waitForFunction(() => document.querySelector('#capture-body').value.includes('.pdf)'));
  const temporary = await body().inputValue();
  assert.match(temporary, /^\[.*\]\(\.\.\/Attachments\/[0-9a-f]{64}\.pdf\)$/);
  await restart();
  await present(temporary);
  assert.equal(await path(), b);
  await shot('attachment-restored');
  assert.equal(await release(), true);
  workspace = first;
  await present(firstDraft);
  assert.equal(await release(), true);
  workspace = other;
  await present(temporary);
  assert.deepEqual(await snapshot(other.root), before);
  const notes = join(other.root, 'Notes');
  await writeFile(notes, 'occupied');
  await body().press('Meta+Enter');
  await panel.locator('[data-state=failed]').waitFor();
  assert.equal(await body().inputValue(), temporary);
  await assert.rejects(readdir(join(other.root, 'Attachments')), {code:'ENOENT'});
  await unlink(notes);
  await save();
  assert.deepEqual(await readdir(notes), [b.split('/').at(-1)]);
  assert.equal(await readFile(join(other.root,b),'utf8'), '# 无标题\n\n' + temporary);
  const pdfFile = temporary.split('/').at(-1).slice(0,-1);
  assert.deepEqual(await readdir(join(other.root,'Attachments')), [pdfFile]);
  assert.deepEqual(await readFile(join(other.root,'Attachments',pdfFile)), pdf.bytes);
  console.log('PASS pending B blocks handoff, resumes first, survives write failure and creates only one PDF Note');

  await present(original);
  const main = await context.newPage();
  await main.setViewportSize({width:1180,height:800});
  await openFullWorkspace(main);
  await main.locator('#new').click();
  const drawer = main.locator('#note-task-drawer');
  await drawer.locator('.capture-previews img').waitFor();
  assert.equal(await drawer.locator('#capture-body').inputValue(), original);
  await drawer.getByRole('button', {name:'另记一条'}).click();
  await insert(drawer.locator('#capture-title'), screenshot, 'paste');
  await drawer.locator('.capture-previews img').waitFor();
  assert.equal(await main.evaluate(() => window.releaseQuickCapture()), true);
  await present(original);
  assert.notEqual(await path(), a);
  await button('放弃这条').click();
  await button('确认放弃').click();
  await panel.waitForFunction(a => document.querySelector('#capture-path')?.value === a, a);
  await panel.locator('.capture-previews img').waitFor();
  assert.equal(await body().inputValue(), original);
  await panel.evaluate(() => { window.holdCreate = true; });
  await body().press('Meta+Enter');
  await panel.waitForFunction(() => window.delayed);
  const delayed = await panel.evaluate(() => window.delayed);
  await body().press('Meta+Enter');
  assert.equal(await release(), false);
  await panel.reload();
  await present('');
  await panel.evaluate(reply => window.nativeReply(...reply), delayed);
  assert.equal(await body().inputValue(), '');
  assert.deepEqual(await readFile(join(other.root,'Attachments',original.split('/').at(-1).slice(0,-1))), screenshot.bytes);
  assert.equal((await readdir(notes)).length, 2);
  assert.deepEqual(await readdir(join(other.privateRoot,'PendingCaptures')), []);
  console.log('PASS drawer handoff, identical B discard preserves A, lost image-only receipt clears private files');

  await body().fill('保留的原草稿');
  const originalPath = await path();
  await button('另记一条').click();
  const submitted = await path();
  await body().fill('临时记录');
  await panel.evaluate(() => { window.loseReceipt = true; });
  await body().press('Meta+Enter');
  await panel.getByText(/保存未完成/).first().waitFor();
  const later = documentFixture('late');
  await insert(body(), later, 'drop');
  await panel.locator('.capture-previews span').waitFor();
  const edited = await body().inputValue();
  const copy = join(other.root,'Attachments', edited.match(/[0-9a-f]{64}\.pdf/)[0]);
  await assert.rejects(readFile(copy), {code:'ENOENT'});
  await restart();
  await present(edited);
  const recovered = await path();
  assert.notEqual(recovered, submitted);
  await panel.locator('.capture-previews span').waitFor();
  await assert.rejects(readFile(copy), {code:'ENOENT'});
  await shot('recovered-late-file');
  await save();
  assert.deepEqual(await readFile(copy), later.bytes);
  assert.equal(await readFile(join(other.root,submitted),'utf8'), '# 无标题\n\n临时记录');
  assert.equal(await readFile(join(other.root,recovered),'utf8'), '# 无标题\n\n' + edited);
  await present('保留的原草稿');
  assert.equal(await path(), originalPath);
  await button('另记一条').click();
  await insert(body(), documentFixture('literal'), 'drop');
  await panel.locator('.capture-previews span').waitFor();
  const link = await body().inputValue();
  await body().fill('~~~\n' + link + '\n~~~');
  assert.equal(await panel.locator('.capture-previews').count(), 0);
  await shot('literal-private');
  await save();
  await assert.rejects(readFile(join(other.root,'Attachments',link.match(/[0-9a-f]{64}\.pdf/)[0])), {code:'ENOENT'});
  assert.deepEqual(await readdir(join(other.privateRoot,'PendingCaptures')), []);
  console.log('PASS lost receipt and read, subsequent file, restart, save, literal-only preview and private cleanup');

  // The drawer also has to retain an uncertain submission when it hands
  // the edited draft to the panel before another save.
  const host = await context.newPage();
  await host.setViewportSize({width:1180,height:800});
  await openFullWorkspace(host);
  await host.locator('#new').click();
  const form = host.locator('#note-task-drawer');
  await form.getByRole('button', {name:'另记一条'}).click();
  const initial = await form.locator('#capture-path').inputValue();
  const field = form.locator('#capture-body');
  await field.fill('窗口接管');
  await host.evaluate(() => { window.loseReceipt = true; });
  await field.press('Meta+Enter');
  await form.locator('[data-state=failed]').waitFor();
  const extra = documentFixture('drawer');
  await insert(field, extra, 'drop');
  await form.locator('.capture-previews span').waitFor();
  const handoff = await field.inputValue();
  assert.equal(await host.evaluate(() => window.releaseQuickCapture()), true);
  await present(handoff);
  assert.notEqual(await path(), initial);
  await save();
  assert.equal(await readFile(join(other.root,initial),'utf8'), '# 无标题\n\n窗口接管');
  assert.deepEqual(await readFile(join(other.root,'Attachments',handoff.match(/[0-9a-f]{64}\.pdf/)[0])), extra.bytes);
  assert.deepEqual(await readdir(join(other.privateRoot,'PendingCaptures')), []);
  await present('保留的原草稿');
  assert.equal(await path(), originalPath);
  console.log('PASS drawer lost receipt, later file, handoff and save preserve the original draft');
}

try {
  await restart();
  const a = '周四带上两版纸样，比较装订方式。', b = '取样书时顺路买一卷描图纸。';
  await present('');
  await title().fill('工作室周会');
  await body().fill(a);
  const original = await path();
  await shot('original');
  assert.equal(await button('另记一条').count(), 1);
  await panel.evaluate(() => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value) {
      if (this === localStorage && key.startsWith('temporary-capture-draft:')) {
        Storage.prototype.setItem = write;
        throw Error('Quota exceeded');
      }
      return write.call(this, key, value);
    };
  });
  await button('另记一条').click();
  await panel.locator('[data-state=failed]').waitFor();
  assert.equal(await path(), original);
  assert.equal(await body().inputValue(), a);
  await button('另记一条').click();
  const temporary = await path();
  assert.notEqual(temporary, original);
  assert.equal(await body().inputValue(), '');
  await button('暂时收起').click();
  assert.equal(events.at(-1).cmd, 'hideCapture');
  await present('');
  await restart();
  await present('');
  assert.equal(await path(), temporary);
  await body().fill(b);
  await body().press('Escape');
  assert.equal(events.at(-1).cmd, 'hideCapture');
  await present(b);
  assert.equal(await button('另记一条').count(), 0);
  await restart();
  await present(b);
  assert.equal(await path(), temporary);
  assert.deepEqual(await files(), []);
  await shot('resumed');
  console.log('PASS empty and edited temporary capture survive hide and Chromium profile restart, no third draft or Note');

  assert.equal(await release(), true);
  workspace = other;
  await present('');
  await body().fill('另一个工作区');
  assert.equal(await release(), true);
  workspace = first;
  await present(b);
  assert.equal(await path(), temporary);
  await writeFile(directory, 'occupied', {flag:'wx'});
  await body().press('Meta+Enter');
  await panel.locator('[data-state=failed]').waitFor();
  assert.equal(await body().inputValue(), b);
  assert.equal(await readFile(directory,'utf8'), 'occupied');
  await unlink(directory);
  await save();
  assert.deepEqual(await files(), [temporary.split('/').at(-1)]);
  assert.equal(await readFile(join(first.root, temporary),'utf8'), '# 无标题\n\n' + b);
  const main = await context.newPage();
  await main.setViewportSize({width:1180,height:800});
  await openFullWorkspace(main);
  await main.locator('nav [data-view=notes]').click();
  await main.locator('#library-recent').click();
  await main.locator('#items [data-path="' + temporary + '"]').waitFor();
  assert.deepEqual(await main.locator('#items [data-path^="Notes/"]').evaluateAll(rows => rows.map(row => row.dataset.path)), [temporary]);
  await main.screenshot({path:join(evidence, 'recent.png')});
  await present(a);
  assert.equal(await title().inputValue(), '工作室周会');
  assert.equal(await path(), original);
  await save();
  assert.equal(await readFile(join(first.root, original),'utf8'), '# 工作室周会\n\n' + a);
  assert.equal((await files()).length, 2);
  await present('');
  console.log('PASS workspace switch, failed exclusive create and retry, only B in Recent Notes, then A and a blank capture');

  await body().fill(a);
  const next = await path();
  await button('另记一条').click();
  await body().fill(b);
  await panel.setViewportSize({width:380,height:350});
  await button('放弃这条').dblclick();
  assert.equal(await body().inputValue(), b);
  await button('放弃这条').click();
  await shot('confirm');
  await button('继续编辑').click();
  assert.equal(await body().inputValue(), b);
  await button('放弃这条').click();
  await button('确认放弃').click();
  await panel.waitForFunction(a => document.querySelector('#capture-body')?.value === a, a);
  assert.equal(await path(), next);
  assert.equal((await files()).length, 2);
  console.log('PASS cancel keeps B and explicit discard returns to the same A without publishing');

  await main.locator('#new').click();
  const drawer = main.locator('#note-task-drawer');
  await drawer.waitFor();
  assert.equal(await drawer.locator('#capture-body').inputValue(), a);
  await drawer.getByRole('button', {name:'另记一条'}).click();
  const interrupted = await drawer.locator('#capture-path').inputValue();
  assert.notEqual(interrupted, next);
  await drawer.locator('#capture-body').fill('来自主窗口');
  assert.equal(await main.evaluate(() => window.releaseQuickCapture()), true);
  await present('来自主窗口');
  assert.equal(await path(), interrupted);
  await body().fill('来自小窗');
  await main.locator('#new').click();
  await drawer.waitFor();
  assert.equal(await drawer.locator('#capture-body').inputValue(), '来自小窗');
  assert.equal(await drawer.getByRole('button', {name:'另记一条'}).count(), 0);
  await main.screenshot({path:join(evidence, 'handoff.png')});
  assert.equal(await main.evaluate(() => window.releaseQuickCapture()), true);
  await present('来自小窗');
  assert.equal(await path(), interrupted);
  console.log('PASS failed draft reservation preserves A, both Mac entry points hand off B under one path');
  await body().fill('等待回执的临时记录');
  await panel.evaluate(() => { window.holdCreate = true; });
  await body().press('Meta+Enter');
  await panel.waitForFunction(() => window.delayed);
  assert.equal(await release(), false);
  await body().press('Meta+Enter');
  const delayed = await panel.evaluate(() => window.delayed);
  await panel.reload();
  await present(a);
  await panel.evaluate(reply => window.nativeReply(...reply), delayed);
  assert.equal(await path(), next);
  assert.equal(await body().inputValue(), a);
  assert.equal((await files()).length, 3);
  await button('另记一条').click();
  const submitted = await path();
  await body().fill(b);
  await panel.evaluate(() => { window.holdCreate = true; });
  await body().press('Meta+Enter');
  await panel.waitForFunction(() => window.delayed);
  await body().fill('提交后继续输入');
  await panel.evaluate(() => window.nativeReply(...window.delayed));
  await panel.waitForFunction(() => !document.querySelector('button[type=submit]').disabled);
  assert.equal(events.at(-1).dismiss, false);
  assert.equal(await readFile(join(first.root, submitted),'utf8'), '# 无标题\n\n' + b);
  const later = await path();
  assert.notEqual(later, submitted);
  await panel.reload();
  await present('提交后继续输入');
  assert.equal(await path(), later);
  await save();
  await present(a);
  assert.equal(await path(), next);
  assert.equal((await files()).length, 5);
  assert.equal(await release(), true);
  workspace = other;
  await present('另一个工作区');
  await exerciseAttachments(a);
  assert.deepEqual(errors, []);
  console.log('PASS lost B reply, double submit and late delivery after reload preserve A and the other workspace');
} finally {
  await context?.close();
  await first.close();
  await other.close();
  await rm(profile, {recursive:true, force:true});
}
