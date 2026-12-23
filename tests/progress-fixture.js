import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {readFile, writeFile, utimes} from 'node:fs/promises';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {ActionRepository} from '../web/actions.js';
import {InitiativeRepository, fingerprint} from '../web/initiatives.js';
import {storageFixture} from './action-adapter.js';

export const current = '已确定施工范围，等待现场测量。';
export const proposal = '现场测量完成，建议安排复核。';
export const approved = '现场测量已完成，周三复核尺寸。';
export const note = '展厅宽 12 米。\n![测量图](survey.pdf)\n![图](data:image/png;base64,U0VDUkVU\nTUlTU0lORw==)';
export const excluded = ['预算不得发送', 'REFERENCE-SECRET', 'ATTACHMENT-SECRET', 'U0VDUkVU', 'TUlTU0lORw==', 'UNRELATED-SECRET', 'UNCHANGED-SECRET', 'DUAL-ROLE-SECRET'];

let compiled = false;
const executable = 'build/progress-ai-' + process.pid;
async function localService(directory) {
  if (!compiled) {
    execFileSync('swiftc', ['-module-cache-path', 'build/swift-cache', 'tests/AIHarness.swift', 'mac/AIService.swift', '-o', executable]);
    compiled = true;
  }
  const child = spawn(executable, [directory]);
  const pending = new Map();
  let id = 0;
  createInterface({input:child.stdout}).on('line', line => {
    const result = JSON.parse(line);
    const request = pending.get(result.id);
    pending.delete(result.id);
    if (result.error) request.reject(Error(result.error)); else request.resolve(result);
  });
  function call(cmd, args = {}) {
    return new Promise((resolve, reject) => {
      pending.set(++id, {resolve, reject});
      child.stdin.write(JSON.stringify({...args, cmd, id}) + '\n');
    });
  }
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    for await (const part of req) raw += part;
    requests.push(JSON.parse(raw));
    if (service.fail) { res.writeHead(503).end(); return; }
    res.end(JSON.stringify({choices:[{message:{content:proposal}}]}));
  });
  const service = {requests, call, fail:false, async close() {
    child.stdin.end();
    server.closeAllConnections();
    server.close();
    await once(child, 'exit');
  }};
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  await call('aiConfigure', {address:'http://127.0.0.1:' + server.address().port + '/v1/chat/completions',
    model:'controlled', token:'synthetic-test-token'});
  return service;
}

export async function progressFixture() {
  const f = await storageFixture();
  const service = await localService(f.privateRoot);
  const adapter = async (cmd, args = {}) => {
    if (cmd === 'read') {
      assert.match(args.path, /^[^/]+\.md$/);
      return {text:await readFile(join(f.root, args.path), 'utf8')};
    }
    if (['aiAnalyze', 'aiSettings', 'aiCancel'].includes(cmd)) return service.call(cmd, args);
    return f.adapter(cmd, args);
  };
  const initial = new InitiativeRepository(adapter, {now:() => '2025-03-01T00:00:00.000Z'});
  const actions = new ActionRepository(adapter);
  await initial.open(); await actions.open();
  const sources = [];
  for (const [path, text, role] of [
    ['测量.md', '等待测量', 'working-note'], ['预算.md', '待核算', 'working-note'],
    ['reference.md', 'REFERENCE-SECRET', 'reference'], ['共享.md', 'DUAL-ROLE-SECRET', 'working-note'], ['旧记录.md', 'UNCHANGED-SECRET', 'working-note'],
    ['其他.md', 'UNRELATED-SECRET', null], ['survey.pdf', 'ATTACHMENT-SECRET', null]
  ]) {
    await writeFile(join(f.root, path), text);
    await utimes(join(f.root, path), 1700000000, 1700000000);
    if (role) sources.push({path, quote:text, fingerprint:fingerprint(text), role});
  }
  sources.push({...sources.find(source => source.path === '共享.md'), role:'reference'});
  await utimes(join(f.root, '共享.md'), 1750000000, 1750000000);
  await utimes(join(f.root, 'reference.md'), 1750000000, 1750000000);
  const record = (await initial.save({title:'展厅改造', goal:'完成样板间', progress:current, status:'active', sources})).record;
  const repository = new InitiativeRepository(adapter); await repository.open();
  await writeFile(join(f.root, '测量.md'), note);
  await writeFile(join(f.root, '预算.md'), '预算不得发送 40321 元');
  await utimes(join(f.root, '测量.md'), 1750000000, 1750000000);
  const todo = (await actions.save({description:'完成现场测量', initiativeId:record.entityId})).record;
  const action = (await actions.save({...todo, status:'completed'}, todo)).record;
  await actions.save({description:'UNRELATED-SECRET'});
  return {f, service, repository, actions, record, action, adapter, owns:() => true,
    async close() { await service.close(); await f.close(); }};
}
