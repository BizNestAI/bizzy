import test from 'node:test';
import assert from 'node:assert/strict';
import { isPlaidSyncDue } from '../src/services/plaid/plaidSyncSchedule.js';
const due = (lastSyncAt, now, options = {}) => isPlaidSyncDue({ lastSyncAt, now, timezone: 'UTC', ...options });
test('afternoon onboarding catches up after 24 hours despite skipping the first morning window', () => {
  const initial = '2026-12-09T21:19:48.683Z';
  assert.equal(due(initial,'2026-12-10T05:15:00Z'),false);
  assert.equal(due(initial,'2026-12-10T21:15:00Z'),false);
  assert.equal(due(initial,'2026-12-10T21:30:00Z'),true);
  assert.equal(due(initial,'2026-12-11T01:22:00Z'),true);
});
test('successful catch-up resets the daily due time without repeated imports each tick', () => {
  assert.equal(due('2026-12-10T21:30:00Z','2026-12-10T21:45:00Z'),false);
  assert.equal(due('2026-12-10T21:30:00Z','2026-12-11T05:15:00Z'),false);
  assert.equal(due('2026-12-10T21:30:00Z','2026-12-11T21:30:00Z'),true);
});
test('preferred hour still refreshes sufficiently old accounts; timezone is respected', () => {
  assert.equal(due('2026-12-09T08:00:00Z','2026-12-10T05:15:00Z'),true);
  assert.equal(due('2026-12-09T08:00:00Z','2026-12-10T04:15:00Z'),false);
  assert.equal(due('2026-12-09T13:00:00Z','2026-12-10T10:15:00Z',{timezone:'America/New_York'}),true);
});
test('restart after preferred hour and missing timestamps catch up; future timestamps do not', () => {
  assert.equal(due('2026-12-08T05:00:00Z','2026-12-10T06:00:00Z'),true);
  assert.equal(due(null,'2026-12-10T18:00:00Z'),true);
  assert.equal(due('invalid','2026-12-10T18:00:00Z'),true);
  assert.equal(due('2026-12-11T05:00:00Z','2026-12-10T18:00:00Z'),false);
});

test('worker checks at startup and prevents overlapping sweeps', async () => {
  const { readFileSync } = await import('node:fs');
  const { runInNewContext } = await import('node:vm');
  const source=readFileSync(new URL('../src/cron/plaidSync.cron.js',import.meta.url),'utf8');
  const lifecycle=source.slice(source.indexOf('export function startPlaidDailySyncCron()'), source.indexOf('async function tick()')).replace('export ','');
  let calls=0, interval, release;
  const context={CRON_DISABLED:false,CRON_INTERVAL_MINUTES:15,SYNC_HOUR:5,console:{info(){},error(){}},setInterval(fn){interval=fn;},tick:async()=>{calls++;await new Promise(resolve=>{release=resolve;});}};
  runInNewContext(lifecycle+';startPlaidDailySyncCron();',context);
  assert.equal(calls,1);
  await interval();assert.equal(calls,1);
  release();await new Promise(resolve=>setImmediate(resolve));
  const next=interval();assert.equal(calls,2);release();await next;
});
