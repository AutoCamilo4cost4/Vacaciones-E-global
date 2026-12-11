import test from 'node:test';
import assert from 'node:assert/strict';
import { countWorkdays, dateOnly, reserveStart } from '../src/date-utils.js';

test('dateOnly rejects impossible calendar dates', () => {
  assert.equal(dateOnly('2024-02-29'), '2024-02-29');
  assert.equal(dateOnly('2025-02-29'), '');
});

test('countWorkdays excludes weekends and weekday holidays only', () => {
  assert.equal(countWorkdays('2024-01-05', '2024-01-09', new Set(['2024-01-05', '2024-01-06'])), 2);
});

test('reserveStart counts backward over weekends and holidays', () => {
  assert.equal(reserveStart('2024-01-08', 1, new Set(['2024-01-05'])), '2024-01-04');
  assert.equal(reserveStart('2024-01-08', 0, new Set()), '2024-01-08');
});
