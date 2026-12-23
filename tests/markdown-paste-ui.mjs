import {openFullWorkspace} from './packaged-page.js';
import assert from 'node:assert/strict';
import {mkdir, readFile, readdir, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {chromium} from 'playwright';
import {safePath} from '../web/core.js';
import {storageFixture} from './action-adapter.js';

const evidence = process.env.PASTE_EVIDENCE_DIR || 'build/validation/markdown-paste';
await mkdir(evidence, {recursive:true});
const manifest = JSON.parse(await readFile('build/web/asset-manifest.json', 'utf8'));
const fixture = await storageFixture();
const {workspaceId} = await fixture.adapter('workspace');
const browser = await chromium.launch({headless:true, executablePath:process.env.CHROME_PATH});
const errors = [], unexpected = [];
let captured;
const opened = [];
const link = 'https://example.org/guide?q=1&lang=zh#intro';
const rich = '<h1>调研提纲</h1><h2>走访计划</h2><ul><li><strong>周五</strong>看展</li><li><em>备选</em>场地</li></ul>'
  + '<ol start="3"><li><a href="https://example.org/a(b)?x=1&amp;y=2">路线</a></li></ol>';
const code = '# keep me\n  if (ready) {\n\n\n\tshow("<tag>");\n  }';
const source = '# 调研提纲\n\n## 走访计划\n\n- **周五**看展\n- *备选*场地\n\n3. [路线](https://example.org/a%28b%29?x=1&y=2)';
const expected = source + '\n\n[' + link + '](' + link + ')\n\n```\n' + code + '\n```';

// Synthetic paste events never touch the system clipboard. Use real files and
// the Swift index, with the same create/compare-before-save bridge as the reader.
async function open(path = '') {
  const page = await browser.newPage({viewport:path ? {width:550,height:440} : {width:1180,height:840}, deviceScaleFactor:2});
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  await page.exposeFunction('bridge', async request => {
    try {
      const {cmd, path, text} = request;
      if (cmd === 'attachmentOpen') {
        assert.equal(request.workspaceId, workspaceId);
        opened.push(request.file);
        return {};
      }
      if (cmd === 'captureSaved') { captured = path; return {}; }
      if (!['read','save','create'].includes(cmd)) return await fixture.adapter(cmd, request);
      if (request.workspaceId !== workspaceId || !safePath(path)) throw Error('Unsafe request');
      const file = join(fixture.root, path);
      if (cmd === 'read') return {text:await readFile(file, 'utf8')};
      if (cmd === 'save' && await readFile(file, 'utf8') !== request.expected) throw Error('CONFLICT');
      await mkdir(join(file, '..'), {recursive:true});
      await writeFile(file, text, {flag:cmd === 'create' ? 'wx' : 'w'});
      return {};
    } catch (error) { return {error:error.message, code:error.code}; }
  });
  await page.addInitScript(() => {
    window.NotesNative = {request:async message => {
      const request = JSON.parse(message);
      window.nativeReply(request.id, await window.bridge(request));
    }};
  });
  await page.route('**/*', async route => {
    const url = new URL(route.request().url()), name = url.pathname.slice(1) || 'index.html';
    if (url.origin !== 'https://notes.test' || !Object.hasOwn(manifest, name)) {
      unexpected.push(url.href);
      return route.abort();
    }
    await route.fulfill({body:await readFile(join('build/web', name)), contentType:manifest[name]});
  });
  if (path) await page.goto('https://notes.test/' + path);
  else await openFullWorkspace(page);
  if (path) await page.evaluate(() => window.presentCapture('isolated'));
  else await page.locator('[data-view=notes]').click();
  return page;
}

async function paste(field, data) {
  return field.evaluate((field, data) => {
    const transfer = new DataTransfer();
    if (data.html) transfer.setData('text/html', data.html);
    if (data.plain) transfer.setData('text/plain', data.plain);
    const event = new ClipboardEvent('paste', {clipboardData:transfer, bubbles:true, cancelable:true});
    field.dispatchEvent(event);
    return event.defaultPrevented;
  }, data);
}

async function boundaries(page, field) {
  // Check the text handler in isolation: the separate file handler may
  // legitimately consume the same event in the running application.
  assert.equal(await page.evaluate(async url => {
    const {bindMarkdownPaste} = await import('./assets/react-host.js');
    const textarea = document.createElement('textarea');
    textarea.id = 'body';
    bindMarkdownPaste(textarea, () => false);
    const transfer = new DataTransfer();
    transfer.items.add(new File(['fixture'], 'note.txt'));
    transfer.setData('text/plain', url);
    return textarea.dispatchEvent(new ClipboardEvent('paste', {clipboardData:transfer, cancelable:true}));
  }, link), true);
  await field.fill('```\n\n```');
  await field.evaluate(node => node.setSelectionRange(4, 4));
  assert.equal(await paste(field, {plain:link}), false, 'keep pasted text literal in a code block');
  await field.fill('前文正文后文');
  await field.evaluate(node => node.setSelectionRange(2, 4));
  const hostile = '<base href="https://unexpected.test"><h3 onclick="window.ran=true">小节</h3>'
    + '<script>window.ran=true</script><iframe src="https://unexpected.test/"></iframe>'
    + '<img src="https://unexpected.test/a" onerror="window.ran=true">'
    + '<a href="javascript:alert(1)">保留文字</a><a href="file:///tmp/test">文件</a>'
    + '<a href="/relative">相对地址</a><span style="font-weight:700">加粗</span>';
  assert.equal(await paste(field, {html:hostile}), true);
  const clean = '\n### 小节\n\n保留文字文件相对地址**加粗**\n';
  assert.equal(await field.inputValue(), '前文' + clean + '后文');
  assert.deepEqual(await field.evaluate(node => [node.selectionStart, node.selectionEnd]), [2 + clean.length, 2 + clean.length]);
  assert.equal(await page.evaluate(() => Boolean(window.ran)), false);
  assert.equal(await paste(field, {plain:'\tline 1\n\n  line 2', html:'<span>unsupported</span>'}), false,
    'native plain paste retains the original text when there is no Markdown representation');
  await field.selectText();
  await paste(field, {html:'<h2>代码</h2><pre>  first<br><br><br>\t```<br>last</pre>'});
  assert.equal(await field.inputValue(), '## 代码\n\n````\n  first\n\n\n\t```\nlast\n````');
  console.log('PASS inert HTML, no requests, fallback, mixed code, selection and caret');
}

async function write(page, field, name) {
  await field.fill('替换');
  await field.selectText();
  await field.dispatchEvent('compositionstart');
  await paste(field, {plain:link});
  assert.equal(await field.inputValue(), '替换');
  await field.dispatchEvent('compositionend');
  await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 0)));
  await paste(field, {html:rich, plain:'调研提纲 走访计划 周五看展 备选场地 路线'});
  console.log(name, 'rich', JSON.stringify(await field.inputValue()));
  await field.press('Enter'); await field.press('Enter');
  await paste(field, {plain:link});
  await field.press('Enter'); await field.press('Enter');
  await paste(field, {html:'<pre><code>' + code.replace('<tag>', '&lt;tag&gt;') + '</code></pre>', plain:code});
  const result = await field.inputValue();
  console.log(name, 'source', JSON.stringify(result));
  await page.screenshot({path:join(evidence, name + '-source.png')});
  return result;
}

async function appendFiles(page, field) {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const pdf = await page.pdf({pageRanges:'1'});
  await field.press('Enter'); await field.press('Enter');
  // The file handler owns this event even when the source offers rich and
  // plain text representations too. Neither fallback may be inserted.
  assert.ok(await field.evaluate((node, bytes) => {
    const data = new DataTransfer();
    data.setData('text/plain', 'https://unexpected.test/duplicate');
    data.setData('text/html', '<b>duplicate</b>');
    for (const [name, base64] of bytes) {
      data.items.add(new File([Uint8Array.from(atob(base64), c => c.charCodeAt(0))], name));
    }
    return !node.dispatchEvent(new ClipboardEvent('paste', {clipboardData:data, bubbles:true, cancelable:true}));
  }, [['照片.png',png.toString('base64')], ['路线.pdf',pdf.toString('base64')]]));
  await page.waitForFunction(() => document.querySelector('#attachment-preview img')?.naturalWidth > 0);
  const directory = join(fixture.root, 'Attachments');
  const files = await readdir(directory);
  assert.equal(files.length, 2);
  const image = files.find(file => file.endsWith('.png')), document = files.find(file => file.endsWith('.pdf'));
  assert.deepEqual(await readFile(join(directory, image)), png);
  assert.deepEqual(await readFile(join(directory, document)), pdf);
  const markdown = expected + '\n\n![照片.png](Attachments/' + image + ')\n[路线.pdf](Attachments/' + document + ')';
  assert.equal(await field.inputValue(), markdown);
  return {markdown, document};
}

try {
  await writeFile(join(fixture.root, 'reference.md'), '# 现场记录\n\n原稿');
  const note = await open(), capture = await open('capture.html');
  await note.locator('#items [data-path="reference.md"]').click();
  await note.locator('#mode').click();
  const body = note.locator('#body'), draft = capture.locator('#capture-body');
  await boundaries(note, body);
  const mainText = await write(note, body, 'note');
  assert.equal(mainText, expected);
  const mixed = await appendFiles(note, body);
  await note.locator('#note-save').click();
  await note.waitForFunction(() => document.querySelector('#save-state').textContent === '已保存到本地');
  await paste(draft, {plain:link});
  const original = await draft.inputValue();
  assert.equal(original, '[' + link + '](' + link + ')');
  await capture.getByRole('button', {name:'另记一条'}).click();
  assert.equal(await draft.inputValue(), '');
  const draftText = await write(capture, draft, 'capture');
  assert.equal(draftText, expected);
  await capture.reload();
  await capture.evaluate(() => window.presentCapture('resumed'));
  assert.equal(await draft.inputValue(), expected);
  await capture.locator('#capture-title').fill('随手记草稿');
  await draft.press('Meta+Enter');
  await draft.waitFor({state:'detached'});
  await capture.evaluate(() => window.presentCapture('original'));
  assert.equal(await draft.inputValue(), original);
  console.log('PASS pasted temporary draft B resumed and saved, original link draft A restored');
  await capture.close(); await note.close();
  for (const [file, title, name] of [['reference.md','现场记录','note'], [captured,'随手记草稿','capture']]) {
    const saved = name === 'note' ? mixed.markdown : expected;
    assert.equal(await readFile(join(fixture.root, file), 'utf8'), '# ' + title + '\n\n' + saved);
    const page = await open();
    await page.locator(`#items [data-path="${file}"]`).click();
    const reading = page.locator('#reading');
    await reading.waitFor();
    await reading.getByRole('heading', {name:'调研提纲', level:1, exact:true}).waitFor();
    assert.equal(await reading.locator('h2').innerText(), '走访计划');
    assert.equal(await reading.locator('ul li strong').innerText(), '周五');
    assert.equal(await reading.locator('ul li em').innerText(), '备选');
    assert.equal(await reading.locator('ol').getAttribute('start'), '3');
    assert.deepEqual(await reading.locator('a').evaluateAll(nodes => nodes.map(node => node.href)),
      ['https://example.org/a%28b%29?x=1&y=2', link]);
    assert.equal(await reading.locator('pre code').textContent(), code + '\n');
    if (name === 'note') {
      await page.waitForFunction(() => document.querySelector('#reading img')?.naturalWidth > 0);
      assert.equal(await reading.locator('[data-attachment]').count(), 2);
      await reading.getByRole('button', {name:'打开附件：路线.pdf'}).click();
      assert.deepEqual(opened, [mixed.document]);
      console.log('PASS link, image and PDF byte readback, PDF open request, literal code, no duplicate fallback');
    } else assert.equal(await reading.locator('[data-attachment]').count(), 0);
    await page.screenshot({path:join(evidence, name + '-reopened.png')});
    // A real browser click must use the saved target. Keep all traffic local.
    const clicked = page.waitForRequest('https://example.org/**');
    await page.route('https://example.org/**', route => {
      return route.fulfill({status:204});
    });
    await reading.locator('a').first().click();
    assert.equal((await clicked).url(), 'https://example.org/a%28b%29?x=1&y=2');
    await page.locator('#mode').click();
    assert.equal(await page.locator('#body').inputValue(), saved);
    await page.close();
    console.log('PASS', name, 'disk, fresh context, semantic reading, editable source');
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(unexpected, []);
} finally { await browser.close(); await fixture.close(); }
