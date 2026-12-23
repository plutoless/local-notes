import {openFullWorkspace} from './packaged-page.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {chromium} from 'playwright';
import {safePath} from '../web/core.js';
import {dailyPlan, planToday} from '../web/actions.js';
import {profiles, snapshot, deliver, reopen} from './workspace-exchange.js';

const assets = 'build/web';
const manifest = JSON.parse(await readFile(join(assets, 'asset-manifest.json'), 'utf8'));
const evidence = process.env.EXCHANGE_EVIDENCE || 'build/validation/208/browser';
await mkdir(evidence, {recursive:true});

async function withBrowser(profile, journey) {
  const context = await chromium.launchPersistentContext(join(profile.privateRoot, 'Browser'), {
    executablePath:process.env.CHROME_PATH, viewport:{width:1280, height:900}, deviceScaleFactor:2, timezoneId:'Asia/Shanghai',
  });
  try {
    const page = context.pages()[0];
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.clock.setFixedTime(new Date('2026-12-28T12:00:00+08:00'));
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      const asset = url.pathname.slice(1) || 'index.html';
      if (url.origin !== 'https://notes.test' || !Object.hasOwn(manifest, asset)) return route.abort();
      return route.fulfill({path:join(assets, asset), contentType:manifest[asset]});
    });
    await page.exposeFunction('bridge', async request => {
      try {
        if (request.cmd === 'read') {
          assert.equal(request.workspaceId, (await profile.adapter('workspace')).workspaceId);
          assert.ok(safePath(request.path));
          return {text:await readFile(join(profile.root, request.path), 'utf8')};
        }
        return await profile.adapter(request.cmd, request);
      } catch (error) { return {error:error.message, code:error.code}; }
    });
    await page.addInitScript(() => {
      window.NotesNative = {request:async message => {
        const request = JSON.parse(message);
        window.nativeReply(request.id, await window.bridge(request));
      }};
    });
    await journey(page);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
}

test('two private capture profiles survive exchange and a reviewed plan merge', async t => {
  const [a,b] = await profiles(t);
  const base = await reopen(a, async repo => (await repo.save({
    description:'核对发布清单', dueDate:'2026-12-31', focusPosition:1,
  })).record);
  const drafts = ['仅保留在甲机的草稿', '仅保留在乙机的草稿'];
  const capture = (profile, index, recover) => withBrowser(profile, async page => {
    await page.setViewportSize({width:540,height:380});
    await page.goto('https://notes.test/capture.html');
    await page.evaluate(() => window.presentCapture('test'));
    const body = page.locator('#capture-body');
    assert.equal(await body.inputValue(), recover ? drafts[index] : '');
    if (!recover) {
      await body.fill(drafts[index]);
      await page.getByText('已保留本机草稿').waitFor();
    } else {
      await page.getByText('已恢复本机草稿。').waitFor();
      await page.screenshot({path:join(evidence, `draft-${index}.png`)});
    }
  });
  const beforeDraft = await snapshot(a);
  await capture(a, 0, false);
  assert.deepEqual(await snapshot(a, drafts), beforeDraft);
  await deliver(await snapshot(a, drafts), b);
  await capture(b, 1, false);
  assert.deepEqual(await snapshot(b, drafts), beforeDraft);
  const branch = (profile, description, plannedDate, focusPosition) => reopen(profile,
    async repo => (await repo.save({...base, description, plannedDate, focusPosition}, base)).record);
  const local = await branch(a, '核对发布清单和说明', '2026-12-25', 1);
  const planned = await branch(b, '核对发布清单和截图', '2026-12-28', 0);
  // A subsequent edit by the old form omits the date but retains the rank.
  const remote = {...planned, description:'核对发布清单和新版截图', revision:crypto.randomUUID(), parents:[planned.revision]};
  delete remote.plannedDate;
  await reopen(b, async repo => {
    await repo.request('actionWrite', {path:`revisions/${base.entityId}/${remote.revision}.json`, text:JSON.stringify(remote)});
  });
  await deliver(await snapshot(b, drafts), a);
  await withBrowser(a, async page => {
    await openFullWorkspace(page);
    const sidebar = page.getByRole('region', {name:'今天', exact:true});
    await sidebar.getByText('今天还没有安排行动。', {exact:true}).waitFor();
    assert.equal(await sidebar.getByRole('listitem').count(), 0);
    await page.getByRole('button', {name:'同步检查',exact:true}).click();
    const dialog = page.getByRole('dialog', {name:'同步检查'});
    const branches = dialog.locator('.sync-branches');
    for (const tip of [local,planned]) {
      await branches.getByText(`${tip.plannedDate} · 排序 ${tip.focusPosition}`, {exact:true}).waitFor();
    }
    const diagnostics = JSON.parse(await dialog.locator('[data-sync-json] pre').textContent());
    assert.deepEqual(diagnostics.versions.find(record => record.revision === remote.revision), remote);
    const history = dialog.locator('.sync-history details').filter({hasText:'待安排 · 排序 1'}).locator('summary');
    await history.click();
    await dialog.getByText('待安排 · 排序 1', {exact:true}).waitFor();
    await history.click();
    await branches.evaluate(node => node.scrollIntoView({block:'center'}));
    await page.screenshot({path:join(evidence,'branches.png'),animations:'disabled'});
    await branches.locator(`[data-revision="${local.revision}"]`).click();
    const plan = dialog.getByLabel('计划安排', {exact:true});
    assert.equal(await plan.inputValue(), local.revision);
    await plan.selectOption('');
    const draft = async () => JSON.parse(await dialog.getByLabel('合并版本 JSON').inputValue());
    assert.deepEqual(await draft(), {...local, plannedDate:null, focusPosition:null});
    await plan.selectOption(remote.revision);
    assert.deepEqual(await draft(), {...local, plannedDate:planned.plannedDate, focusPosition:0});
    await plan.evaluate(node => node.scrollIntoView({block:'center'}));
    await page.screenshot({path:join(evidence,'choice.png'),animations:'disabled'});
    await dialog.getByRole('button', {name:'保存解决结果到本地',exact:true}).click();
    await dialog.getByText('无待处理冲突', {exact:true}).waitFor();
    await page.reload();
    await sidebar.getByText(local.description, {exact:true}).waitFor();
    assert.equal(await sidebar.getByRole('listitem').count(), 1);
    await page.locator('nav [data-view=focus]').click();
    await page.getByRole('button', {name:'打开行动：' + local.description, exact:true}).waitFor();
  });
  await deliver(await snapshot(a, drafts), b);
  for (const [index,profile] of [a,b].entries()) {
    await capture(profile, index, true);
    await reopen(profile, async repo => {
      const {today} = await dailyPlan(repo, planned.plannedDate);
      assert.equal(today.length, 1);
      assert.equal(today[0].description, local.description);
      assert.equal(today[0].focusPosition, 0);
      assert.deepEqual(new Set(today[0].parents), new Set([local.revision, remote.revision]));
    });
    await snapshot(profile, drafts);
  }
});

test('Today swaps adjacent rows after offline appends tie on two Macs', async t => {
  const [a,b] = await profiles(t);
  const day = '2026-12-28';
  const append = (profile, description) => reopen(profile, async repo => {
    const {record} = await repo.save({description});
    return (await planToday(repo, record, day)).record;
  });
  const first = await append(a, '预订场地');
  await deliver(await snapshot(a), b);
  const left = await append(a, '确认展签');
  const right = await append(b, '安排布展');
  const [beforeA, beforeB] = await Promise.all([snapshot(a), snapshot(b)]);
  await deliver(beforeA, b);
  await deliver(beforeB, a);
  const [second,third] = [left,right].sort((x,y) => x.entityId.localeCompare(y.entityId));
  for (const profile of [a,b]) {
    await reopen(profile, async repo => {
      const {today} = await dailyPlan(repo, day);
      assert.deepEqual(today, [first,second,third]);
      assert.deepEqual(today.map(row => row.focusPosition), [1,2,2]);
    });
  }
  await withBrowser(b, async page => {
    await openFullWorkspace(page);
    await page.locator('nav [data-view=focus]').click();
    const rows = page.locator('[data-focus-section=priorities]');
    const card = rows.locator('.card').filter({hasText:first.description});
    await card.locator('summary').click();
    await card.getByRole('button', {name:'下移'}).click();
    await rows.locator('h3').first().getByText(second.description, {exact:true}).waitFor();
    assert.deepEqual(await rows.locator('h3').allTextContents(), [second,first,third].map(row => row.description));
    await page.screenshot({path:join(evidence,'offline-reorder.png'),animations:'disabled'});
  });
  await deliver(await snapshot(b), a);
  for (const profile of [a,b]) {
    await profile.removeIndex();
    await reopen(profile, async repo => {
      const {today} = await dailyPlan(repo, day);
      assert.deepEqual(today.map(row => row.entityId), [second,first,third].map(row => row.entityId));
      assert.deepEqual(today[0].parents, [second.revision]);
      assert.deepEqual(today.slice(1), [first, third]);
    });
  }
});

test('a tied run crossing the visible Today page swaps only rows seven and eight', async t => {
  const [a,b] = await profiles(t);
  const day = '2026-12-28';
  const ordered = await reopen(a, async repo => {
    for (let i = 1; i <= 11; i++) {
      await repo.save({description:'核对展品 ' + i, plannedDate:day, focusPosition:1});
    }
    return (await dailyPlan(repo, day)).today;
  });
  const expected = ordered.map(row => row.entityId);
  [expected[6], expected[7]] = [expected[7], expected[6]];
  await withBrowser(a, async page => {
    await openFullWorkspace(page);
    await page.locator('nav [data-view=focus]').click();
    const rows = page.locator('[data-focus-section=priorities]');
    const card = rows.locator('.card').nth(6);
    await card.locator('summary').click();
    assert.equal(await rows.locator('.card').count(), 7);
    await card.getByRole('button', {name:'下移'}).click();
    await card.getByText(ordered[7].description, {exact:true}).waitFor();
    await page.screenshot({path:join(evidence,'cross-page.png'), animations:'disabled'});
  });
  await deliver(await snapshot(a), b);
  await reopen(b, async repo => {
    const {today} = await dailyPlan(repo, day);
    assert.deepEqual(today.map(row => row.entityId), expected);
    assert.deepEqual(today.slice(0, 6), ordered.slice(0, 6));
  });
});

test('a change to the clicked Action prevents moving a tied neighbor on its behalf', async t => {
  const [a,b] = await profiles(t);
  const day = '2026-12-28';
  const first = await reopen(a, async repo => {
    const first = (await repo.save({description:'确定日期', plannedDate:day, focusPosition:1})).record;
    for (const description of ['发送邀请', '整理名单']) await repo.save({description, plannedDate:day, focusPosition:2});
    return first;
  });
  await deliver(await snapshot(a), b);
  await reopen(b, repo => repo.save({...first, description:'已改期'}, first));
  const incoming = await snapshot(b);
  await withBrowser(a, async page => {
    await openFullWorkspace(page);
    await page.locator('nav [data-view=focus]').click();
    const card = page.locator('[data-focus-section=priorities] .card').first();
    await card.locator('summary').click();
    // Deliver to disk while the displayed plan and its SQLite index are stale.
    await deliver(incoming, a);
    await card.getByRole('button', {name:'下移'}).click();
    await page.locator('#notice').waitFor({state:'visible'});
  });
  assert.deepEqual(await snapshot(a), incoming);
});
