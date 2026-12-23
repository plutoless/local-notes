import test from 'node:test';
import assert from 'node:assert/strict';
import {previousDay} from '../web/actions.js';

test('yesterday follows the local calendar across month, year, leap day and DST boundaries', () => {
  for (const [day, previous] of [
    ['2026-01-01', '2025-12-31'],
    ['2024-03-01', '2024-02-29'],
    ['2026-03-01', '2026-02-28'],
    ['2026-03-09', '2026-03-08'],
    ['2026-11-02', '2026-11-01']
  ]) {
    assert.equal(previousDay(day), previous, day);
  }
});
