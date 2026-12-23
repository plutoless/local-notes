import assert from 'node:assert/strict';
import {mkdir, readFile, readdir, writeFile, utimes} from 'node:fs/promises';
import {join} from 'node:path';
import {chromium, webkit} from 'playwright';
import {ActionRepository, planToday} from '../web/actions.js';
import {storageFixture} from './action-adapter.js';
import {installNotePreview} from './note-preview.js';

const directory = 'build/validation/notes-only' + (process.env.WEBKIT ? '-wk' : '');
await mkdir(directory,{recursive:true});
const fixture = await storageFixture();
const browser = await (process.env.WEBKIT ? webkit : chromium).launch({headless:true, executablePath: process.env.WEBKIT ? process.env.WEBKIT_PATH : process.env.CHROME_PATH});
const page = await browser.newPage({viewport:{width:1180,height:800},deviceScaleFactor:2,locale:'zh-CN'});
const errors = [], commands = [];
page.setDefaultTimeout(5500);
page.on('pageerror', error => {errors.push(error.message); console.log(error.message);});
const shot = name => page.screenshot({path:join(directory,name + '.png')});
const rows = page.locator('#items [data-path]');
const ideas = [
  ['海边散步的路线','出发前在巷口买一杯咖啡，沿着旧铁路走到灯塔。\n\n## 沿途想看的地方\n\n过了白色的小桥，右手边有一家旧书店。傍晚可以回到码头，等最后一班轮渡。\n\n记得带上相机和一卷黑白胶片。'],
  ['读书摘记','把窗户打开，等街道上的声音慢慢安静下来。'],
  ['周末的菜单','番茄烩饭、蒜香口蘑，配一点新鲜罗勒。'],
  ['给书房添一盏灯','桌面宽度 120 厘米。落地灯放在靠窗的一侧。'],
  ['春天的种植计划','迷迭香、薄荷和罗勒分开种。'],
  ['雨天的声音','屋檐、树叶和街角咖啡馆的收音机。']
];
try {
  for (const [i,[title,body]] of ideas.entries()) {
    const path=join(fixture.root,i ? title+'.md':'reference.md');
    await writeFile(path,'# '+title+'\n\n'+body);
    const date=new Date(Date.now()-i*86400000);
    await utimes(path,date,date);
  }
  const repository = new ActionRepository(fixture.adapter);
  await repository.open();
  for (const description of ['确认周末的车票','把路线发给小林','去书店取书']) {
    await planToday(repository, (await repository.save({description})).record);
  }
  await installNotePreview(page,fixture,async (request,run) => {
    if (request.cmd === 'actionQuery' && request.planGroup) commands.push(request);
    if (request.cmd==='takeCapture') return {};
    if (request.cmd==='create') {
      assert.match(request.path,/^Notes\/note-[\da-f-]+\.md$/i);
      await mkdir(join(fixture.root,'Notes'),{recursive:true});
      await writeFile(join(fixture.root,request.path),request.text,{flag:'wx'});
      return {};
    }
    return run();
  });
  await page.addInitScript(()=>{window.webkit={messageHandlers:{notes:{postMessage:message=>window.NotesNative.request(message)}}};});
  await page.goto('https://notes.test/');
  await rows.nth(5).waitFor();
  assert.equal(await page.locator('#shell').isVisible(),false);
  assert.equal(await page.locator('#today-sidebar').isVisible(),false);
  const today = page.locator('#notes-today button');
  await today.getByText('确认周末的车票').waitFor();
  assert.equal(await today.locator('.today-count').innerText(),'3');
  await shot('list');
  await rows.first().click();
  await page.locator('#body').waitFor();
  await page.waitForFunction(()=>document.activeElement.id==='body');
  assert.equal(await page.locator('#body').inputValue(),ideas[0][1]);
  await shot('writing');
  for(const width of [760,380]) {
    await page.setViewportSize({width,height:620});
    await shot('writing-'+width);
    assert.ok(await page.evaluate(()=>['html','.collection','main'].every(s=>{const n=document.querySelector(s);return n.scrollWidth<=n.clientWidth+1})));
  }
  await page.setViewportSize({width:1180,height:800});
  await page.locator('#body').fill(ideas[0][1]+'\n\n下一站');
  await page.waitForFunction(()=>document.querySelector('#save-state').dataset.state==='saved');
  assert.ok((await readFile(join(fixture.root,'reference.md'),'utf8')).endsWith('下一站'));
  await page.keyboard.press('Meta+k');
  await page.waitForFunction(()=>document.activeElement.id==='search');
  await page.locator('#search').fill('罗勒');
  await page.waitForFunction(()=>document.querySelectorAll('#items [data-path]').length===2);
  await rows.first().click();
  await page.waitForFunction(()=>document.querySelector('#title').value==='周末的菜单');
  await page.locator('#new-note').click();
  await page.waitForFunction(()=>document.activeElement.id==='capture-body');
  await page.locator('#capture-body').fill('明天去公园看雨后的玉兰。');
  await shot('new');
  await page.keyboard.press('Meta+Enter');
  await page.waitForFunction(()=>!document.querySelector('dialog[open]') && document.querySelector('#body').value.includes('玉兰'));
  await rows.nth(6).waitFor();
  assert.equal((await readdir(join(fixture.root,'Notes'))).length,1);
  assert.equal(await page.locator('#search').inputValue(),'');
  assert.ok(commands.length && commands.every(r=>r.planGroup==='today' && r.limit===7));
  await today.click();
  await page.locator('.home-tools').getByRole('heading',{name:'今天',exact:true}).waitFor();
  await page.locator('#items').getByText('去书店取书',{exact:true}).first().waitFor();
  await page.locator('#show-notes').click();
  await today.getByText('确认周末的车票').waitFor();
  await page.waitForFunction(()=>document.activeElement.id==='body' && document.activeElement.value.includes('玉兰'));
  assert.notEqual(await page.evaluate(()=>localStorage.getItem('desktop-layout')),'workspace');
  await page.locator('#notes-options summary').click();
  await shot('tools');
  await page.locator('#notes-sync').click();
  await page.locator('.sync-panel[open]').waitFor();
  await page.keyboard.press('Escape');
  await page.locator('.sync-panel[open]').waitFor({state:'detached'});
  for (const destination of ['initiatives','organize']) {
    await page.locator('#notes-options summary').click();
    await page.locator('[data-destination='+destination+']').click();
    await page.locator('nav [data-view='+destination+'].active').waitFor();
    await page.locator('#show-notes').click();
    await page.waitForFunction(()=>document.activeElement.id==='body' && document.activeElement.value.includes('玉兰'));
  }
  await page.locator('#notes-options summary').click();
  await page.locator('#notes-select').click();
  await page.locator('#recent-link').waitFor();
  await rows.first().click();
  await rows.nth(1).click();
  assert.equal(await page.locator('#library-location').innerText(), '已选 2 篇');
  assert.ok(await rows.first().evaluate(row=>row.querySelector('.recent-check').getBoundingClientRect().right <= row.querySelector('h3').getBoundingClientRect().left));
  await shot('selection');
  await page.locator('#recent-select').click();
  await page.locator('#notes-options summary').click();
  await page.locator('#show-workspace').click();
  await page.locator('#today-sidebar button').first().waitFor();
  await page.reload();
  await page.locator('#today-sidebar button').first().waitFor();
  await page.locator('#show-notes').click();
  await rows.nth(6).waitFor();
  await page.locator('#new-note').waitFor();
  await page.reload();
  await rows.nth(6).waitFor();
  await page.locator('#new-note').waitFor();
  await page.keyboard.press('Meta+n');
  await page.locator('#capture-body').waitFor();
  assert.equal(await page.locator('#capture-body').inputValue(),'');
  assert.deepEqual(errors,[]);
  console.log('PASS compact notes, autosave, search, capture, Today, sync, projects, organization, layout switch and restart');
} catch(error) {
  await shot('failure');
  console.log(await page.locator('body').innerText().then(s=>s.slice(-450)));
  throw error;
} finally { await browser.close(); await fixture.close(); }
