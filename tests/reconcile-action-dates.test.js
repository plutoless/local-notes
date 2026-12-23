import test from 'node:test';
import assert from 'node:assert/strict';
import {reconcileActionDates} from '../web/reconcile-action-dates.js';
import {fingerprint} from '../web/initiatives.js';
import {friday, monday, suggestion, unrelated, notes} from './quote-date-fixture.js';

const fingerprints = new Map([...notes].map(([path, text]) => [path, fingerprint(text)]));

test('one conflicting commitment retains both passages, independent of selection order', () => {
  const a = suggestion(friday), b = suggestion(monday);
  const other = {...b, description: unrelated, sources: [{...b.sources[0], quote: '周一给海岬发送报价单。'}]};
  const result = reconcileActionDates([a, other, b, b], fingerprints);
  assert.equal(result.length, 2);
  assert.deepEqual(result[0].sources, [...a.sources, ...b.sources].map(s => ({...s, noteFingerprint: s.fingerprint})));
  assert.deepEqual(result[1], other);
  assert.deepEqual(reconcileActionDates([b, a], fingerprints), [result[0]]);
  assert.equal(a.sources.length, 1);
});

test('different destinations, non-Actions and suggestions without competing dates stay separate', () => {
  const a = suggestion(friday), b = suggestion(monday);
  const rows = [a, {...b, placement: '产品跟进'}, {...b, candidateType: 'progress'},
    suggestion({...monday, date: friday.date}), suggestion({...monday, date: undefined})];
  assert.deepEqual(reconcileActionDates(rows, fingerprints), rows);
});
