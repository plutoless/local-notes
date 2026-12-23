import test from 'node:test';
import assert from 'node:assert/strict';
import {groupPriorSelections} from '../web/react/focus-model.ts';

test('Monday separates Sunday from earlier plans in selection order, independently of deadlines and edits', () => {
  const friday = {plannedDate:'2026-03-06', dueDate:'2026-03-08', modifiedAt:'2026-03-09T03:00:00Z'};
  const sunday = {plannedDate:'2026-03-08', dueDate:null};
  const thursday = {plannedDate:'2026-03-05', dueDate:'2026-03-09'};
  const prior = Object.freeze([friday, sunday, thursday]);
  assert.deepEqual(groupPriorSelections(prior, '2026-03-09'), {yesterday:[sunday], earlier:[friday, thursday]});
  assert.deepEqual(groupPriorSelections([friday], '2026-03-09'), {yesterday:[], earlier:[friday]});
  assert.deepEqual(groupPriorSelections([], '2026-03-09'), {yesterday:[], earlier:[]});
});

test('yesterday follows the local calendar across month, year, leap day and DST boundaries', () => {
  for (const [day, previous, older] of [
    ['2026-01-01', '2025-12-31', '2025-12-30'],
    ['2024-03-01', '2024-02-29', '2024-02-28'],
    ['2026-03-01', '2026-02-28', '2026-02-27'],
    ['2026-03-09', '2026-03-08', '2026-03-07'],
    ['2026-11-02', '2026-11-01', '2026-10-31']
  ]) {
    const a = {plannedDate:previous}, b = {plannedDate:older};
    assert.deepEqual(groupPriorSelections([b, a], day), {yesterday:[a], earlier:[b]}, day);
  }
});
