import test from 'node:test';
import assert from 'node:assert/strict';
import { loadAllPipelineRows } from '../src/services/bookkeeping/reconciliationPagination.js';

test('reads past 1000 rows, including older transaction months', async () => {
  const rows = Array.from({ length: 1350 }, (_, id) => ({ id, month: id < 1000 ? '2026-05' : '2025-12' }));
  const ranges = [];
  const result = await loadAllPipelineRows(() => ({ range: async (start, end) => {
    ranges.push([start, end]);
    return { data: rows.slice(start, end + 1) };
  } }));
  assert.deepEqual(result, rows);
  assert.deepEqual(ranges, [[0,499],[500,999],[1000,1499]]);
});

test('fails instead of returning misleading partial totals when a later page fails', async () => {
  await assert.rejects(loadAllPipelineRows(() => ({ range: async (start) =>
    start ? { error: new Error('unavailable') } : { data: Array(500).fill({ id: 1 }) }
  })), /unavailable/);
});
