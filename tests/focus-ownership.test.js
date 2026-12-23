import test from 'node:test';
import assert from 'node:assert/strict';
// Exercise the shipped controller, including its generated presentation import.
import {FocusScreen} from '../build/web/focus-screen.js';
import {localDay} from '../web/actions.js';

test('a released or replaced home cannot reclaim the visible legacy list after a delayed query', async()=>{
  const previous=globalThis.document;
  const nodes=new Map();
  const node=()=>({hidden:false,textContent:'legacy page',classList:{add(){},remove(){}},dataset:{}});
  globalThis.document={activeElement:node(),querySelector(selector){if(!nodes.has(selector))nodes.set(selector,node());return nodes.get(selector);}};
  try {
    for(const transition of ['release','workspace']) {
      let resolve; const pending=new Promise(r=>resolve=r);
      const actions={repository:{query:()=>pending}};
      const screen=new FocusScreen(actions,{repository:{query:()=>pending}},()=>{},()=>{});
      screen.active=true;
      const result=screen.show();
      if(transition==='release')screen.release(); else actions.repository={query:()=>pending};
      const list=globalThis.document.querySelector('#items');list.textContent='legacy page';
      resolve({actions:[],hasMore:false});
      await result;
      assert.equal(list.textContent,'legacy page');
    }
  }finally{globalThis.document=previous;}
});

test('a rejected submitted home operation settles without notifying its replacement owner',async()=>{
  for(const transition of ['release','workspace','current']) {
    const notices=[];const actions={repository:{}};
    const screen=new FocusScreen(actions,{},()=>{},message=>notices.push(message));
    let reject;const pending=new Promise((_,fail)=>reject=fail);
    const result=screen.run(()=>pending);
    if(transition==='release')screen.release();
    if(transition==='workspace')actions.repository={};
    reject(Error('Controlled submitted write failure'));await result;
    assert.deepEqual(notices,transition==='current'?['Controlled submitted write failure']:[]);
  }
});

test('a home refresh cannot authorize focus after release while its query is pending',async()=>{
  const previous=globalThis.document;const nodes=new Map();
  globalThis.document={activeElement:{dataset:{}},querySelector(selector){if(!nodes.has(selector))nodes.set(selector,{hidden:false,classList:{add(){},remove(){}}});return nodes.get(selector);}};
  try {
    let resolve;const pending=new Promise(r=>resolve=r);
    const repository={query:()=>pending};const screen=new FocusScreen({repository},{repository},()=>{},()=>{});screen.active=true;
    const result=screen.refreshOwned(repository);screen.release();resolve({actions:[],hasMore:false});
    assert.equal(Boolean(await result),false);
  }finally{globalThis.document=previous;}
});

test('an intentional navigation handoff reports its failure only in the originating workspace',async()=>{
  for(const replaced of [false,true]) {
    const notices=[];const actions={repository:{}};
    const screen=new FocusScreen(actions,{},()=>{},message=>notices.push(message));
    let reject;const pending=new Promise((_,fail)=>reject=fail);
    const result=screen.run(()=>pending,true);screen.release();if(replaced)actions.repository={};
    reject(Error('Controlled destination failure'));await result;
    assert.deepEqual(notices,replaced?[]:['Controlled destination failure']);
  }
});

test('late pagination failure preserves replacement loading status and navigation context',async()=>{
  const previous=globalThis.document;const nodes=new Map();
  globalThis.document={activeElement:{dataset:{}},querySelector(selector){if(!nodes.has(selector))nodes.set(selector,{hidden:false,textContent:'',classList:{add(){},remove(){}}});return nodes.get(selector);}};
  try {
    for(const replaced of [false,true]) {
      let reject;const pending=new Promise((_,fail)=>reject=fail);
      const repository={query:()=>pending}, actions={repository}, notices=[];
      const screen=new FocusScreen(actions,{repository},()=>{},message=>notices.push(message));screen.active=true;
      screen.pageRepository=repository;
      screen.request=1;
      screen.model={day:localDay(), pages:{earlier:{actions:[{entityId:'kept'}], offset:99, limit:99, hasMore:true}}};
      const result=screen.pageFocus('earlier',198,99);
      if(replaced){screen.release();actions.repository={};globalThis.document.querySelector('#index-state').textContent='新工作区正在载入…';}
      reject(Error('Controlled pagination failure'));await result;
      assert.equal(screen.model.pages.earlier.offset,99);
      assert.equal(screen.model.pages.earlier.actions[0].entityId,'kept');
      assert.equal(globalThis.document.querySelector('#index-state').textContent,replaced?'新工作区正在载入…':'');
      assert.deepEqual(notices,replaced?[]:['Controlled pagination failure']);
    }
  }finally{globalThis.document=previous;}
});

test('superseded home reads do not propagate stale errors, while current reads remain retryable failures',async()=>{
  const previous=globalThis.document;const nodes=new Map();
  globalThis.document={activeElement:{dataset:{}},querySelector(selector){if(!nodes.has(selector))nodes.set(selector,{hidden:false,classList:{add(){},remove(){}}});return nodes.get(selector);}};
  try {
    let rejectOld,rejectCurrent;
    const old=new Promise((_,fail)=>rejectOld=fail),current=new Promise((_,fail)=>rejectCurrent=fail);
    let response=old;const repository={query:()=>response};
    const screen=new FocusScreen({repository},{repository},()=>{},()=>{});screen.active=true;
    const older=screen.show();response=current;const latest=screen.show();
    rejectOld(Error('Superseded query failure'));assert.equal(await older,undefined);
    const failure=assert.rejects(latest,/Current query failure/);rejectCurrent(Error('Current query failure'));await failure;
    response=Promise.reject(Error('Released query failure'));
    const released=screen.show();screen.release();assert.equal(await released,undefined);
  }finally{globalThis.document=previous;}
});

test('a group page and a background refresh can finish in either order without losing focus or loading state', async () => {
  const previous = globalThis.document;
  const nodes = new Map();
  const row = {dataset:{focusRow:'next'}, closest:()=>null, focus() { globalThis.document.activeElement = this; }};
  const node = () => ({classList:{add(){}, remove(){}}, closest:()=>null, querySelectorAll:()=>[row]});
  globalThis.document = {activeElement:node(), querySelector(selector) {
    if (!nodes.has(selector)) nodes.set(selector, node());
    return nodes.get(selector);
  }};
  try {
    for (const pageFirst of [true, false]) {
      globalThis.document.activeElement = node();
      const pending = Promise.withResolvers();
      let pause = false;
      const repository = {query:async ({planGroup, offset}) => {
        if (pause && planGroup === 'earlier' && Boolean(offset) !== pageFirst) await pending.promise;
        const entityId = offset ? 'next' : pause ? 'refreshed' : 'first';
        return {actions:[{entityId}], hasMore:!offset};
      }};
      const screen = new FocusScreen({repository}, {repository}, () => {}, assert.fail);
      screen.active = true;
      screen.mount = () => {};
      try {
        await screen.show();
        pause = true;
        const refresh = screen.show();
        const page = screen.pageFocus('earlier', 99, 99);
        await (pageFirst ? page : refresh);
        pending.resolve();
        await Promise.all([page, refresh]);
        assert.equal(screen.model.pages.earlier.actions[0].entityId, 'next');
        assert.equal(screen.model.pages.today.actions[0].entityId, 'refreshed');
        assert.equal(globalThis.document.querySelector('#index-state').textContent, '');
        assert.equal(globalThis.document.activeElement, row);
      } finally { screen.release(); }
    }
  } finally { globalThis.document = previous; }
});
