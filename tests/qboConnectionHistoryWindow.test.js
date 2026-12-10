import test from 'node:test';
import assert from 'node:assert/strict';
import { qboConnectionHistoryWindow } from '../src/services/accounting/qboConnectionHistoryWindow.js';
import { completedWindow } from '../src/services/accounting/operatingForecastModel.js';
import { trailingMonthWindow } from '../src/utils/monthKey.js';

for (const [name, timestamp, timezone, first, last] of [
  ['December signup', '2026-12-09T18:00:00Z', 'America/New_York', '2025-12', '2026-11'],
  ['January rollover', '2027-01-15T18:00:00Z', 'America/New_York', '2026-01', '2026-12'],
  ['business calendar before UTC month boundary', '2027-01-01T00:30:00Z', 'America/Los_Angeles', '2025-12', '2026-11'],
  ['business calendar after local month boundary', '2026-12-31T23:30:00Z', 'Pacific/Auckland', '2026-01', '2026-12'],
]) {
  test(`initial import matches all forecast source months: ${name}`, () => {
    const now = new Date(timestamp);
    const { startYear, startMonth, months } = qboConnectionHistoryWindow({ now, timezone });
    const imported = trailingMonthWindow({ anchorYear: startYear, anchorMonth: startMonth, count: months }).map(row => row.monthKey.slice(0, 7));
    assert.equal(imported.length, 12);
    assert.equal(imported[0], first);
    assert.equal(imported.at(-1), last);
    assert.deepEqual(imported, completedWindow(now, timezone).map(month => month.slice(0, 7)));
  });
}

test('missing reporting timezone cannot silently select a different calendar', () => {
  assert.throws(() => qboConnectionHistoryWindow({ now: new Date('2026-12-09T18:00:00Z') }), /reporting_timezone_required/);
});
