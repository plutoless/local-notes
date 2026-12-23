import {openFullWorkspace} from './packaged-page.js';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {readFile, writeFile, mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {storageFixture} from './action-adapter.js';
const phase = process.env.PHASE || 'after';
const evidence = process.env.READER_EDITING_EVIDENCE_DIR || 'build/issue82-browser-first';
const fixture = await storageFixture();
const browser = await chromium.launch({headless: true, ...(process.env.CHROME_PATH ? {executablePath: process.env.CHROME_PATH} : {})});
await mkdir('build', {recursive: true});
try {
  const page = await browser.newPage({viewport: {width: 1180, height: 800}, deviceScaleFactor: 2});
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  let writes = 0;
  const sourcePath = join(fixture.root, 'reference.md');
  await page.exposeFunction('bridge', async request => {
    try {
      if (request.cmd === 'workspace' || request.cmd === 'metadata' || (request.cmd.startsWith('action') || request.cmd.startsWith('reference'))) {
        const result = await fixture.adapter(request.cmd, request);
        return result;
      }
      const workspace = await fixture.adapter('workspace');
      if (request.workspaceId !== workspace.workspaceId) throw Error('Workspace changed; reopen the note');
      const path = join(fixture.root, request.path || '');
      switch (request.cmd) {
        case 'read': return {text: await readFile(path, 'utf8')};
        case 'save': writes++; if (await readFile(path, 'utf8') !== request.expected) throw Error('CONFLICT'); await writeFile(path, request.text); return {};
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
    const body = phase === 'before' && name === 'style.css'
      ? execFileSync('git', ['show', 'a3a5e2943537480a6efe7780fa8e4ba8f86e9ca3:web/style.css'])
      : await readFile(join(assets, name));
    await route.fulfill({body, contentType: manifest[name]});
  });

  await mkdir(evidence, {recursive:true});
  const open=async()=>{await page.locator('[data-view=notes]').click();await page.locator('#items [data-path="reference.md"]').click();await page.locator('#reading').waitFor({state:'visible'});};
  // Exercise the same textarea through paragraph changes and a real file reopen.
  const heading = '## 材料与工艺', emphasis = '封面选用 **棉纸**，内页用 *轻型纸*。', plain = '周四带两份样书去工作室。';
  const neighbor = '\n\n```sh\n# preserve this comment\n  echo "**literal**"\n```\n\n# 第二批样书  \n';
  const prefix = '# 样书装订记录\r\n\r\n';
  const markdown = prefix + [heading, emphasis, plain].join('\r\n\r\n') + neighbor;
  await writeFile(sourcePath, markdown);
  await openFullWorkspace(page); await open(); await page.locator('#mode').click();
  const field = page.getByLabel('笔记正文', {exact:true});
  const source = markdown.slice(prefix.length).replaceAll('\r\n','\n');
  const select = (start,end=start) => field.evaluate((n,[a,b]) => n.setSelectionRange(a,b,'backward'), [start,end]);
  const shot = name => page.screenshot({path: join(evidence,name+'.png')});
  const cdp = await page.context().newCDPSession(page);
  const preview = page.locator('.paragraph-preview');
  const strong = preview.locator('strong').filter({hasText:'棉纸'});
  const section = preview.getByText('材料与工艺', {exact:true});
  await select(0);
  await page.keyboard.press('ArrowRight');
  await strong.waitFor();
  await section.waitFor({state:'hidden'});
  assert.equal(await preview.locator('em').innerText(),'轻型纸');
  assert.equal(await preview.getByText('literal',{exact:true}).isVisible(),false);
  await shot('heading');
  await page.keyboard.press('ArrowDown'); await page.keyboard.press('ArrowDown');
  await section.waitFor();
  await strong.waitFor({state:'hidden'});
  await shot('emphasis');
  await select(heading.length - 1, source.indexOf(plain) + 1);
  await page.keyboard.press('Shift+ArrowLeft');
  assert.deepEqual(await field.evaluate(n=>[n.selectionStart,n.selectionEnd,n.selectionDirection]),
    [heading.length-2,source.indexOf(plain)+1,'backward']);
  await section.waitFor({state:'hidden'});
  await strong.waitFor({state:'hidden'});
  await shot('selection');
  assert.equal(await field.inputValue(),source);
  assert.equal(await readFile(sourcePath,'utf8'),markdown);
  await select(source.indexOf(plain)+2);
  await strong.waitFor();
  await section.waitFor();
  await cdp.send('Input.imeSetComposition',{text:'下五',selectionStart:2,selectionEnd:2});
  await shot('candidate');
  await page.waitForTimeout(800); // Hold a candidate beyond the autosave interval.
  assert.equal(writes,0);
  assert.equal(await page.evaluate(()=>Object.keys(localStorage).some(key=>key.startsWith('draft:'))),false);
  assert.equal(await readFile(sourcePath,'utf8'),markdown);
  await cdp.send('Input.insertText',{text:'下午'});
  await page.locator('#note-save').click();
  await page.waitForFunction(()=>document.querySelector('#save-state').textContent==='已保存到本地');
  const expected = markdown.replace('周四','周四下午');
  assert.equal(await readFile(sourcePath,'utf8'),expected);
  await page.reload(); await open(); await page.locator('#mode').click();
  assert.equal(await field.inputValue(),source.replace('周四','周四下午'));
  await shot('reopen');
  console.log('PASS active paragraph markers, backward selection, held IME candidate, exact mixed endings and fenced source on reopen');
  const saveFile = async expected => {
    await page.locator('#note-save').click();
    await page.waitForFunction(()=>document.querySelector('#save-state').textContent==='已保存到本地');
    assert.equal(await readFile(sourcePath,'utf8'),expected);
  };
  const reopen = async () => { await page.reload(); await open(); await page.locator('#mode').click(); };
  const mixedTitle = '# 标题\r\n\r\n';
  for (const [raw, start, end, edited] of [
    ['甲\r\n\r\n乙\n\n丙', 1, 4, '甲\n\n丙'],
    ['A\nB\r\nC', 1, 2, 'AB\r\nC'],
    ['A\rX\nB', 2, 3, 'A\r\n\nB'],
  ]) {
    await writeFile(sourcePath,mixedTitle+raw);
    await reopen();
    await select(start,end);
    await field.press('Backspace');
    await saveFile(mixedTitle+edited);
    await field.press('ControlOrMeta+z');
    assert.equal(await field.inputValue(),raw.replace(/\r\n?/g,'\n'));
    await saveFile(mixedTitle+raw);
    await field.press('ControlOrMeta+Shift+z');
    await saveFile(mixedTitle+edited);
    await reopen();
    assert.equal(await field.inputValue(),edited.replace(/\r\n?/g,'\n'));
  }
  const loneCR = '# 标题\r\r正文\n# 第二节';
  await writeFile(sourcePath,loneCR);
  await page.reload(); await open();
  await shot('lone-cr');
  assert.equal(await page.getByRole('heading',{name:'标题',exact:true}).count(),1);
  assert.equal(await page.getByRole('heading',{name:'第二节',exact:true}).count(),1);
  assert.equal(await page.locator('#reading p').getAttribute('data-source-line'),'2');
  assert.equal(await readFile(sourcePath,'utf8'),loneCR);
  await page.locator('#mode').click();
  assert.equal(await field.inputValue(),'正文\n# 第二节');
  await select(2);
  await page.keyboard.insertText('保留');
  await saveFile(loneCR.replace('正文','正文保留'));
  await reopen();
  assert.equal(await field.inputValue(),'正文保留\n# 第二节');
  console.log('PASS standalone CR title, paragraph and second heading stay aligned on read, edit and reopen');
  // Engines can report the same two backspaces as one or two history steps.
  // Check every intermediate draft the browser actually exposes.
  const grouped = mixedTitle + 'A\nB\r\nC';
  await writeFile(sourcePath,grouped);
  await reopen();
  await select(5);
  await page.keyboard.insertText('!');
  for (let i=0; i<4; i++) await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Backspace');
  assert.equal(await field.inputValue(),'B\nC!');
  const draftText = () => page.evaluate(() => {
    const key = Object.keys(localStorage).find(key => key.startsWith('draft:') && key.endsWith(':reference.md'));
    return key ? JSON.parse(localStorage.getItem(key)).text : null;
  });
  const undoBackspaces = async () => {
    await page.keyboard.press('ControlOrMeta+z');
    if (await field.inputValue() === 'AB\nC!') {
      assert.equal(await draftText(),mixedTitle+'AB\r\nC!');
      await page.keyboard.press('ControlOrMeta+z');
      return 2;
    }
    return 1;
  };
  const undoSteps = await undoBackspaces();
  assert.equal(await field.inputValue(),'A\nB\nC!');
  assert.equal(await draftText(),grouped+'!');
  await field.press('ControlOrMeta+z');
  assert.equal(await field.inputValue(),'A\nB\nC');
  assert.equal(await draftText(),null);
  assert.equal(await page.evaluate(()=>window.hasUnsavedChanges()),false);
  await field.press('ControlOrMeta+Shift+z');
  assert.equal(await draftText(),grouped+'!');
  await page.keyboard.press('ControlOrMeta+Shift+z');
  if (await field.inputValue() === 'AB\nC!') {
    assert.equal(await draftText(),mixedTitle+'AB\r\nC!');
    await page.keyboard.press('ControlOrMeta+Shift+z');
  }
  assert.equal(await draftText(),mixedTitle+'B\r\nC!');
  await undoBackspaces();
  await saveFile(grouped+'!');
  await reopen();
  assert.equal(await field.inputValue(),'A\nB\nC!');
  console.log('PASS undo and redo preserve intermediate draft bytes and clear dirty state on full undo, backspace undo steps:',undoSteps);
  const leading = '\n# 正式标题\n\n正文\n\n# 第二节';
  await writeFile(sourcePath,leading);
  await page.reload(); await open();
  await shot('leading-title');
  assert.equal(await page.getByRole('heading',{name:'正式标题',exact:true}).count(),1);
  assert.equal(await page.getByRole('heading',{name:'第二节',exact:true}).count(),1);
  assert.equal(await page.locator('#reading h1').first().getAttribute('data-source-line'),'1');
  assert.equal(await page.locator('#reading p').getAttribute('data-source-line'),'3');
  await page.locator('#mode').click();
  assert.equal(await page.getByLabel('笔记标题',{exact:true}).inputValue(),'正式标题');
  await select(2);
  await page.keyboard.insertText('保留');
  await saveFile(leading.replace('正文','正文保留'));
  await reopen();
  assert.equal(await field.inputValue(),'正文保留\n\n# 第二节');
  console.log('PASS exact mixed-ending deletion, undo, redo, reopen and leading blank title with original source lines');
  const original='# 浏览器编辑验收 Chinese English\n\n## 保留原文\n\n- [ ] 原文复选框\n\n'+'中文 English 长段落。\n\n'.repeat(70);
  await writeFile(sourcePath,original);
  await page.addInitScript(()=>{window.browserKeys=[];document.addEventListener('keydown',e=>window.browserKeys.push({key:e.key,isTrusted:e.isTrusted,target:e.target.id}),true);});
  await openFullWorkspace(page);await open();
  await page.setViewportSize({width:393,height:852});
  await page.locator('#mode').click();const body=page.locator('#body');await body.waitFor();
  const initial=await body.inputValue();
  await body.evaluate(n=>{window.compositionReceipt=[];for(const type of ['compositionstart','compositionupdate','compositionend','beforeinput','input'])n.addEventListener(type,e=>compositionReceipt.push({type,data:e.data,inputType:e.inputType,isComposing:e.isComposing,isTrusted:e.isTrusted,value:n.value,selection:[n.selectionStart,n.selectionEnd]}));n.setSelectionRange(0,0);});
  // Browser-engine composition via DevTools; this is not an OS input method.
  await cdp.send('Input.imeSetComposition',{text:'中文候选',selectionStart:4,selectionEnd:4});
  assert.equal(await body.evaluate(n=>n===document.activeElement),true);
  assert.equal(await body.evaluate(n=>getComputedStyle(n).outlineStyle),'solid');
  await page.screenshot({path:`${evidence}/browser-composition-393.png`});
  await cdp.send('Input.imeSetComposition',{text:'',selectionStart:0,selectionEnd:0});
  assert.equal(await body.inputValue(),initial,'browser cancellation retains the original editor text');
  assert.equal(await readFile(sourcePath,'utf8'),original,'cancelled browser composition does not persist text');
  await cdp.send('Input.imeSetComposition',{text:'中文确认',selectionStart:4,selectionEnd:4});
  await cdp.send('Input.insertText',{text:'中文已确认'});
  assert.ok((await body.inputValue()).includes('中文已确认'));
  const events=await page.evaluate(()=>compositionReceipt);
  await writeFile(`${evidence}/composition-events.json`,JSON.stringify(events,null,2));
  assert.ok(events.some(e=>e.type==='compositionstart'&&e.isTrusted));
  assert.ok(events.some(e=>e.type==='compositionupdate'&&e.isTrusted));
  // Chromium CDP emits untrusted compositionend; record that limit explicitly.
  assert.ok(events.some(e=>e.type==='compositionend'&&e.data==='中文已确认'));
  assert.ok(events.some(e=>e.type==='input'&&e.isTrusted&&e.isComposing&&e.data==='中文已确认'));
  await page.keyboard.press('Shift+ArrowLeft');
  assert.equal(await body.evaluate(n=>n.selectionEnd-n.selectionStart),1,'browser keyboard selection remains usable after composition');
  const range=await body.evaluate(n=>[n.selectionStart,n.selectionEnd]);
  await page.locator('#global-search-open').click();await page.getByRole('button',{name:'关闭搜索',exact:true}).click();
  assert.deepEqual(await body.evaluate(n=>[n.selectionStart,n.selectionEnd]),range,'search close retains editor selection');
  await page.locator('#note-save').click();await page.waitForFunction(()=>document.querySelector('#save-state').textContent==='已保存到本地');
  const saved=await readFile(sourcePath,'utf8');assert.equal(saved,original.replace('## 保留原文','中文已确认## 保留原文'));
  await page.locator('#mode').click();await page.locator('#mode').click();
  assert.deepEqual(await body.evaluate(n=>[n.selectionStart,n.selectionEnd]),range,'Read/Edit retains source selection');
  const firstDocumentKeys=await page.evaluate(()=>window.browserKeys);
  await page.reload();await open();await page.locator('#mode').click();
  assert.ok((await body.inputValue()).includes('中文已确认'),'reload reads the persisted real Markdown');
  // Hold only the shared deferred leave-focus fallback; a trusted Tab is newer intent.
  await page.evaluate(()=>{window.heldLeave=[];window.originalTimeout=window.setTimeout;window.setTimeout=(fn,delay,...args)=>{if(delay===0&&typeof fn==='function'&&String(fn).includes('task-leave-decision')&&String(fn).includes('origin.focus')){heldLeave.push(()=>fn(...args));return -820;}return originalTimeout(fn,delay,...args);};});
  await body.fill('保留的未保存草稿 Browser draft');await page.locator('#back').click();
  await page.getByRole('button',{name:'继续编辑',exact:true}).click();
  assert.equal(await body.inputValue(),'保留的未保存草稿 Browser draft');
  assert.equal(await page.evaluate(()=>heldLeave.length),1,'real note Continue uses the shared deferred restoration');
  await page.keyboard.press('Tab');
  const destination=await page.evaluate(()=>({id:document.activeElement.id,tag:document.activeElement.tagName,text:document.activeElement.textContent}));
  assert.notEqual(destination.id,'back');
  await page.evaluate(()=>{for(const run of heldLeave.splice(0))run();});
  const after=await page.evaluate(()=>({id:document.activeElement.id,tag:document.activeElement.tagName,text:document.activeElement.textContent}));
  await writeFile(`${evidence}/receipt.json`,JSON.stringify({input:'Chromium DevTools engine composition; not actual OS IME; CDP compositionend is untrusted',events,browserKeys:[...firstDocumentKeys,...await page.evaluate(()=>window.browserKeys)],cancelSourceUnchanged:true,saveReadback:true,reload:true,searchSelection:true,readEditSelection:true,continueDestination:destination,afterHeldFallback:after,shared105Pass:JSON.stringify(destination)===JSON.stringify(after)},null,2));
  assert.deepEqual(after,destination,'shared105: newer browser Tab must survive the prior Continue fallback');
  await page.evaluate(()=>window.setTimeout=originalTimeout);
  await page.locator('#back').click();await page.getByRole('button',{name:'放弃更改并离开',exact:true}).click();
  assert.equal(await readFile(sourcePath,'utf8'),saved,'discard never writes the retained draft');
  await page.reload();await open();await page.locator('#mode').click();assert.ok((await body.inputValue()).includes('中文已确认'));
  const receipt=JSON.parse(await readFile(`${evidence}/receipt.json`,'utf8'));Object.assign(receipt,{discardReadback:true,reloadAfterDiscard:true,noFormalRecordWrites:!fixture.calls.some(call=>call.cmd==='actionWrite'),savedSHA256:createHash('sha256').update(saved).digest('hex'),finalDiskSHA256:createHash('sha256').update(await readFile(sourcePath)).digest('hex')});assert.equal(receipt.noFormalRecordWrites,true);await writeFile(`${evidence}/receipt.json`,JSON.stringify(receipt,null,2));
  assert.deepEqual(errors,[]);
  console.log('PASS browser-engine composition/cancel/commit, keyboard caret/selection, Read/Edit/search return, real Markdown save/reload/continue/discard and newer Tab');
} finally { await browser.close(); await fixture.close(); }
