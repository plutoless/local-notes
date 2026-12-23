import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile, writeFile, utimes} from 'node:fs/promises';
import {join} from 'node:path';
import {InitiativeRepository} from '../web/initiatives.js';
import {CandidateRepository, CandidateReview, batchesFor, validateResponse} from '../web/organization.js';
import {prepareProgressReview} from '../web/progress-review.js';
import {progressFixture, current, note, proposal, approved, excluded} from './progress-fixture.js';

const open = (fixture, options) => prepareProgressReview({...fixture, ...options});
const omitBudget = review => new Set([review.sources.findIndex(row => row.label === '预算.md')]);

test('Progress disclosure matches URLSession, rejection and Action confirmation cannot approve a proposal', async t => {
  const s = await progressFixture(); t.after(() => s.close());
  const {record, repository, service, adapter, f} = s;
  const history = () => repository.history(record.entityId);
  const canceled = await open(s);
  assert.deepEqual(canceled.sources.map(row => row.label).sort(), ['当前进展', '预算.md', '测量.md', '行动 · 已完成'].sort());
  await canceled.cancel();
  await assert.rejects(canceled.send(new Set()));
  assert.equal(service.requests.length, 0);
  const first = await open(s);
  const omitted = omitBudget(first);
  const {body} = first.preview(omitted);
  assert.equal(service.requests.length, 0);
  assert.equal(await first.send(omitted), proposal);
  assert.deepEqual(service.requests, [body]);
  const sent = JSON.stringify(body);
  for (const text of excluded) assert.ok(!sent.includes(text), text);
  for (const text of [current, '展厅宽 12 米', '已完成', '完成现场测量']) assert.ok(sent.includes(text), text);
  await first.cancel();
  await assert.rejects(first.accept(proposal));
  assert.deepEqual(await history(), [record]);

  const candidates = new CandidateRepository(adapter);
  await candidates.open();
  const review = new CandidateReview(adapter, candidates);
  await review.open();
  const batch = batchesFor([{path:'测量.md', text:note}])[0];
  const [fields] = validateResponse(JSON.stringify({candidates:[{type:'action', content:'向业主确认尺寸',
    placement:'展厅改造', reasoning:'测量记录', relevance:'待确认', sources:[{fragmentId:batch.fragmentId, quote:'展厅宽 12 米'}]}]}), batch);
  const candidate = (await candidates.save({...fields, status:'suggested'})).record;
  const pending = await open(s);
  await pending.send(omitBudget(pending));
  await review.decide(candidate, 'attach', {targetId:record.entityId});
  assert.deepEqual(await history(), [record]);
  await assert.rejects(pending.accept(approved), /变化/);

  const second = await open(s);
  await second.send(omitBudget(second));
  const accepted = await second.accept(approved);
  await assert.rejects(second.accept('重复点击'));
  assert.deepEqual(accepted.parents, [record.revision]);
  assert.deepEqual(accepted.sources, record.sources);
  assert.equal((await history()).length, 2);
  const other = f.connect();
  try {
    const restarted = new InitiativeRepository(other.adapter);
    await restarted.open();
    assert.deepEqual((await restarted.query({entityId:record.entityId})).actions, [accepted]);
    assert.equal(accepted.progress, approved);
    assert.equal(await readFile(join(f.root, '测量.md'), 'utf8'), note);
  } finally { await other.close(); }

  // The next review cannot undo a confirmed decision, even after a service error.
  await writeFile(join(f.root, '测量.md'), '新增尺寸待确认');
  const later = Date.parse(accepted.modifiedAt) / 1000 + 5;
  await utimes(join(f.root, '测量.md'), later, later);
  const followup = await open(s, {record:accepted});
  service.fail = true;
  await assert.rejects(followup.send(new Set()), /HTTP 503/);
  await followup.cancel();
  assert.deepEqual((await repository.query({entityId:record.entityId})).actions, [accepted]);
  assert.equal((await history()).length, 2);
});

test('Progress rechecks original bytes, Action and Initiative revisions before disclosure and adoption', async t => {
  const s = await progressFixture(); t.after(() => s.close());
  const {f, service, actions, action, repository, record} = s;
  const replace = async text => {
    const path = join(f.root, '测量.md');
    await writeFile(path, text);
    await utimes(path, 1750000000, 1750000000);
  };
  const before = await open(s);
  await replace(note.replace('12', '18'));
  await assert.rejects(before.send(omitBudget(before)), /变化/);
  assert.equal(service.requests.length, 0);
  await replace(note);
  const after = await open(s);
  await after.send(omitBudget(after));
  await replace(note.replace('12', '18'));
  await assert.rejects(after.accept(approved), /变化/);
  await replace(note);
  const changedAction = await open(s);
  await actions.save({...action, status:'todo'}, action);
  await assert.rejects(changedAction.send(omitBudget(changedAction)), /变化/);
  assert.equal(service.requests.length, 1);
  const changedProgress = await open(s);
  await changedProgress.send(omitBudget(changedProgress));
  const newer = (await repository.save({...record, progress:'手工更新的进展'}, record)).record;
  await assert.rejects(changedProgress.accept(approved), /变化/);
  assert.deepEqual((await repository.query({entityId:record.entityId})).actions, [newer]);
  assert.equal((await repository.history(record.entityId)).length, 2);
});

test('Progress failure, canceled verification and late responses preserve the previous decision', async t => {
  const s = await progressFixture(); t.after(() => s.close());
  const {service, record, repository} = s;
  const review = await open(s);
  service.fail = true;
  await assert.rejects(review.send(omitBudget(review)), /HTTP 503/);
  assert.equal(service.requests.length, 1);
  service.fail = false;
  const checking = review.send(omitBudget(review));
  await review.cancel();
  await assert.rejects(checking);
  assert.equal(service.requests.length, 1);
  const arrived = Promise.withResolvers(), reply = Promise.withResolvers();
  const delayed = await open(s, {adapter:(cmd, args) => {
    if (cmd === 'aiAnalyze') { arrived.resolve(); return reply.promise; }
    if (cmd === 'aiCancel') return {};
    return s.adapter(cmd, args);
  }});
  const sending = delayed.send(omitBudget(delayed));
  await arrived.promise;
  await delayed.cancel();
  reply.resolve({text:proposal});
  await assert.rejects(sending);
  await assert.rejects(delayed.accept(approved));
  assert.deepEqual(await repository.history(record.entityId), [record]);
});

test('a peer revision arriving at the guarded Progress write wins even before its index and current file catch up', async t => {
  const s = await progressFixture(); t.after(() => s.close());
  const {record, adapter} = s;
  const peer = {...record, progress:'另一位编辑已更新', parents:[record.revision], revision:crypto.randomUUID()};
  const repository = new InitiativeRepository(async (cmd, args) => {
    if (cmd === 'actionWrite' && args.expectedRevision) {
      await adapter('actionWrite', {workspaceId:record.workspaceId, path:`revisions/${record.entityId}/${peer.revision}.json`, text:JSON.stringify(peer)});
    }
    return adapter(cmd, args);
  });
  await repository.open();
  const review = await open(s, {repository});
  await review.send(omitBudget(review));
  await assert.rejects(review.accept(approved), /变化/);
  await repository.open();
  assert.deepEqual((await repository.query({entityId:record.entityId})).actions, [peer]);
  assert.equal((await repository.history(record.entityId)).length, 2);
});

test('each source can be excluded and changing the configured service invalidates consent', async t => {
  const s = await progressFixture(); t.after(() => s.close());
  const review = await open(s);
  const all = new Set(review.sources.keys());
  await assert.rejects(review.send(all), /至少选择/);
  assert.equal(s.service.requests.length, 0);
  const onlyNote = new Set(all);
  onlyNote.delete(review.sources.findIndex(row => row.label === '测量.md'));
  await review.send(onlyNote);
  const supplied = JSON.parse(s.service.requests[0].messages[1].content);
  assert.deepEqual(supplied.map(source => source.label), ['测量.md']);
  assert.ok(!JSON.stringify(supplied).includes('U0VDUkVU'));
  const another = await open(s);
  await s.service.call('aiConfigure', {address:review.address, model:'other-controlled-model'});
  await assert.rejects(another.send(omitBudget(another)), /变化/);
  assert.equal(s.service.requests.length, 1);
  assert.deepEqual(await s.repository.history(s.record.entityId), [s.record]);
});

test('Progress removes complete embedded destinations from preview and the controlled endpoint', async t => {
  const s = await progressFixture(); t.after(() => s.close());
  const source = [
    '普通正文。',
    '![附件](<data:text/plain,alpha(test)SECRET-TAIL>)',
    '![附件](data:text/plain,a(b(c))NESTED-TAIL)',
    '<img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB\nCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=">',
    "<img src='DATA:text/plain;base64,FIRST\r\nSECOND'>",
    '保留后文。'
  ].join('\n');
  await writeFile(join(s.f.root, '测量.md'), source);
  const review = await open(s);
  const omitted = omitBudget(review);
  const {body, problem} = review.preview(omitted);
  assert.equal(problem, '');
  assert.equal(s.service.requests.length, 0);
  await review.send(omitted);
  assert.deepEqual(s.service.requests, [body]);
  for (const value of [review.sources, body, s.service.requests]) {
    const text = JSON.stringify(value);
    assert.match(text, /普通正文。/);
    assert.match(text, /保留后文。/);
    assert.doesNotMatch(text, /alpha|SECRET-TAIL|NESTED-TAIL|iVBOR|CAQAAA|FIRST|SECOND/);
  }
});

test('unbounded embedded data blocks disclosure until the affected source is excluded', async t => {
  const s = await progressFixture(); t.after(() => s.close());
  for (const source of ['![附件](<data:text/plain,alpha(test)UNSAFE)', '![附件](data:text/plain,abc(def)UNSAFE',
      '<img src="data:image/png;base64,abc\nUNSAFE', 'data:text/plain,abc\nUNSAFE',
      '<img src="d&#97;t&Tab;a&colon;image/png;base64,UNSAFE', '![附件](<data&#x3a;text/plain,UNSAFE)',
      'd\na\tt a&#58;text/plain,UNSAFE']) {
    await writeFile(join(s.f.root, '测量.md'), source);
    const review = await open(s);
    const omitted = omitBudget(review);
    const {body, problem} = review.preview(omitted);
    assert.match(problem, /排除/);
    assert.ok(!JSON.stringify(body).includes('UNSAFE'));
    const count = s.service.requests.length;
    await assert.rejects(review.send(omitted), /排除/);
    assert.equal(s.service.requests.length, count);
    omitted.add(review.sources.findIndex(row => row.label === '测量.md'));
    await review.send(omitted);
    assert.equal(s.service.requests.length, count + 1);
    assert.ok(!JSON.stringify(s.service.requests.at(-1)).includes('UNSAFE'));
  }
});

test('encoded data schemes never disclose attachment bytes or rewrite surrounding prose', async t => {
  const s = await progressFixture(); t.after(() => s.close());
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
  const prose = '普通正文。A &amp; B，标签&#58; 甲，&#x64;ay，metadata: 记录。';
  const sources = [
    prose,
    '<img src="data&#58;image/png;base64,' + png + '">',
    '![附件](<data&#x3a;text/plain,PRIVATE-EMBEDDED>)',
    "<img src='DaTa&colon;image/png;base64," + png + "'>",
    '![附件](&#x44;&#97;&#x54;&#65;&#00058;text/plain,a(b)NESTED-TAIL)',
    '<img src="&#9;d&Tab;a&#10;t&NewLine;a&#x20;&colon;image/png;base64,' + png + '">',
    '![图](d \ta\nt\ra :image/png;base64,' + png + ')',
    '<img src="d&#97ta&#58image/png;base64,' + png + '">',
    '原样保留 https://example.test/?a=1&amp;b=2 及后文。'
  ];
  await writeFile(join(s.f.root, '测量.md'), sources.join('\n'));
  const review = await open(s);
  const omitted = omitBudget(review);
  const {body, problem} = review.preview(omitted);
  assert.equal(problem, '');
  assert.equal(s.service.requests.length, 0);
  await review.send(omitted);
  assert.deepEqual(s.service.requests, [body]);
  const received = JSON.parse(s.service.requests[0].messages[1].content).find(item => item.label === '测量.md');
  assert.equal(received.text, review.sources.find(item => item.label === '测量.md').text);
  assert.deepEqual(received.text.split('\n'), [
    prose, '<img src="[已省略内嵌资料]">', '![附件](<[已省略内嵌资料]>)', "<img src='[已省略内嵌资料]'>",
    '![附件]([已省略内嵌资料])', '<img src="[已省略内嵌资料]">', '![图]([已省略内嵌资料])',
    '<img src="[已省略内嵌资料]">', sources.at(-1)
  ]);
  assert.doesNotMatch(JSON.stringify(s.service.requests), /iVBOR|SUVORK5CYII|PRIVATE-EMBEDDED|NESTED-TAIL/);
});
