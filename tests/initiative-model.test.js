import test from 'node:test';
import assert from 'node:assert/strict';
import {initiativeSources, initiativeEnding} from '../web/react/initiative-model.js';
test('source groups preserve quotes, duplicate paths, identity and supplied order', () => {
  const sources = Object.freeze([{path:'相同.md',quote:'原文一',role:'reference'}, {path:'工作.md',quote:'- [ ] 只读',role:'working-note'}, {path:'相同.md',quote:'原文二',role:'reference'}].map(Object.freeze));
  assert.deepEqual(initiativeSources(sources,'reference'), [sources[0],sources[2]]);
  assert.deepEqual(initiativeSources(sources,'working-note'), [sources[1]]);
  assert.deepEqual(initiativeSources([],'reference'), []);
});
test('ending projects each unfinished member and only eligible destinations without changing decisions', () => {
  const actions = ['todo','in-progress','waiting','later','completed','canceled'].map((status,index)=>({entityId:String(index),initiativeId:'here',status,revision:'v1'}));
  actions.push({entityId:'independent',initiativeId:null,status:'todo'}, {entityId:'elsewhere',initiativeId:'other',status:'todo'});
  const decisions = Object.freeze({'0':{kind:'completed',revision:'v1'},'2':{kind:'move',target:'later',revision:'v1'},'stale':'canceled'});
  const model = initiativeEnding(actions,[{entityId:'here',status:'active'}, {entityId:'later',status:'later'}, {entityId:'active',status:'active'}, {entityId:'ended',status:'ended'}],'here',decisions);
  assert.deepEqual(model.choices.map(({action,value})=>[action.entityId,value]), [['0','completed'],['1',''],['2','move:later'],['3','']]);
  assert.deepEqual(model.targets.map(item=>item.entityId),['later','active']);
  assert.equal(model.choices[0].action,actions[0]);
});
test('restoring an ending draft keeps only choices for the reviewed revision', () => {
  const actions = ['edited','legacy','unknown','unchanged','new','pending'].map(entityId =>
    ({entityId, initiativeId: 'orders', status: 'in-progress', revision: 'current'}));
  const decisions = {
    edited: {kind: 'canceled', revision: 'previous'},
    legacy: 'completed',
    unknown: {kind: 'independent'},
    pending: {revision: 'current'},
    unchanged: {kind: 'move', target: 'next', revision: 'current'}
  };
  const {choices} = initiativeEnding(actions, [{entityId: 'next', status: 'active'}], 'orders', decisions);
  assert.deepEqual(choices.map(row => row.value), ['', '', '', 'move:next', '', '']);
});

test('recent working links follow local modification times while references keep their order', () => {
  const sources = ['missing', 'old', 'recent', 'old'].map(path => ({role: 'working-note', path}));
  const references = ['old', 'recent'].map(path => ({role: 'reference', path}));
  const metadata = [{path: 'recent', modified: 2}, {path: 'old', modified: 1}];
  const links = Object.freeze([...sources, ...references]);
  assert.deepEqual(initiativeSources(links, 'working-note', metadata), [sources[2], sources[1], sources[3], sources[0]]);
  assert.deepEqual(initiativeSources(links, 'reference', metadata), references);
});
