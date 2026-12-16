import test from 'node:test';
import assert from 'node:assert/strict';
import { trackTransactionImport, transactionImportView, getTransactionImportProgress, TRANSACTION_IMPORT_JOB } from '../src/services/quickbooks/qboTransactionImportProgress.js';
import { qboEnvName } from '../src/utils/qboEnv.js';

const now = new Date('2026-12-16T12:00:00Z');
const job = (extra = {}) => ({ id: 'history', business_id: 'a', qbo_env: qboEnvName, job_type: TRANSACTION_IMPORT_JOB, status: 'running',
  started_at: '2026-12-16T11:55:00Z', result_details: [{ realm_id: 'realm', stage: 'transactions', completed: 3, total: 12 }], ...extra });
const view = jobs => transactionImportView({ jobs, realmId: 'realm', now });

function fixture() {
  const store = { qbo_backfill_jobs: [], quickbooks_tokens: [{ business_id: 'a', qbo_env: qboEnvName, realm_id: 'realm' }] }, calls = [];
  const db = { store, from(table) {
    let rows = [...(store[table] || [])], patch, incoming;
    const query = { select() { return this; }, eq(key, value) { rows = rows.filter(row => row[key] === value); calls.push([table, key, value]); return this; },
      lt(key, value) { rows = rows.filter(row => row[key] < value); return this; },
      or(expression) { const cutoff = expression.split('.lt.')[1]; rows = rows.filter(row => !row.result_details?.[0]?.updated_at || row.result_details[0].updated_at < cutoff); return this; },
      in(key, values) { rows = rows.filter(row => values.includes(row[key])); return this; }, order() { return this; }, limit(n) { rows = rows.slice(0, n); return this; },
      update(value) { patch = value; return this; }, insert(value) { incoming = value; return this; },
      single: async () => {
        if (store[table].some(row => ['queued','running'].includes(row.status) && row.business_id === incoming.business_id && row.qbo_env === incoming.qbo_env && row.job_type === incoming.job_type)) return { error: { code: '23505' } };
        const row = { ...incoming, id: `job-${store[table].length}` }; store[table].push(row); return { data: row, error: null };
      }, maybeSingle: async () => ({ data: rows[0] || null, error: null }),
      then(resolve) { if (patch) rows.forEach(row => Object.assign(row, patch)); return Promise.resolve({ data: rows, error: null }).then(resolve); } };
    return query;
  } };
  return { db, store, calls };
}

test('onboarding moves from financial reports to real entity progress, then becomes ready', () => {
  const financial = job({ id: 'financial', job_type: 'health_snapshot_backfill', started_at: '2026-12-16T11:50:00Z', months_done: 8, months_total: 12 });
  assert.equal(view([financial]).stage, 'financial_reports');
  assert.equal(view([financial]).completed, 8);
  const importing = view([financial, job()]);
  assert.equal(importing.stage, 'transactions'); assert.equal(importing.active, true); assert.equal(importing.completed, 3);
  const complete = view([job({ status: 'completed', finished_at: now.toISOString() })]);
  assert.equal(complete.active, false); assert.equal(complete.status, 'complete'); assert.equal(complete.initialImport, false);
});

test('a new onboarding run takes precedence over an older completed import', () => {
  const progress = view([job({ status: 'completed', started_at: '2026-12-15T12:00:00Z' }), job({ id: 'financial', job_type: 'health_snapshot_backfill' })]);
  assert.equal(progress.active, true); assert.equal(progress.stage, 'financial_reports');
});

test('failures, cancellation and missing or stale heartbeats cannot spin indefinitely', () => {
  for (const status of ['failed','canceled','cancelled','partial']) { assert.equal(view([job({ status })]).active, false); assert.equal(view([job({ status })]).status, 'failed'); }
  assert.equal(view([job({ started_at: '2026-12-16T08:00:00Z' })]).status, 'interrupted');
  assert.equal(view([job({ started_at: null })]).status, 'interrupted');
  assert.equal(view([job({ started_at: '2026-12-16T08:00:00Z', result_details: [{ updated_at: '2026-12-16T11:59:00Z' }] })]).active, true);
});

test('another realm or another selected Tax year cannot supply the loading state', () => {
  assert.equal(view([job({ result_details: [{ realm_id: 'foreign' }] })]).active, false);
  assert.equal(transactionImportView({ jobs: [job()], realmId: 'realm', area: 'tax', taxYear: 2025, now }).active, false);
  assert.equal(transactionImportView({ jobs: [job()], realmId: 'realm', area: 'tax', taxYear: 2026, now }).active, true);
});

test('status reads enforce business and environment filters and never create or restart a job', async () => {
  const f = fixture(); f.store.qbo_backfill_jobs.push(job(), job({ business_id: 'b' }), job({ qbo_env: qboEnvName === 'production' ? 'sandbox' : 'production' }));
  const before = JSON.stringify(f.store);
  const progress = await getTransactionImportProgress({ db: { from: f.db.from }, businessId: 'a', now });
  assert.equal(progress.active, true);
  assert.ok(f.calls.some(([table, key, value]) => table === 'qbo_backfill_jobs' && key === 'business_id' && value === 'a'));
  assert.ok(f.calls.some(([table, key, value]) => table === 'qbo_backfill_jobs' && key === 'qbo_env' && value === qboEnvName));
  assert.equal(JSON.stringify(f.store), before);
});

test('durable progress remains running through data import and publishing, then records successful completion', async () => {
  const f = fixture();
  const result = await trackTransactionImport({ db: f.db, businessId: 'a', total: 12, now: () => now, run: async progress => {
    assert.equal(f.store.qbo_backfill_jobs[0].status, 'running');
    await progress({ realm_id: 'realm', completed: 3 });
    assert.equal(f.store.qbo_backfill_jobs[0].result_details[0].completed, 3);
    await progress({ stage: 'tax_preparation', completed: 12 });
    assert.equal(f.store.qbo_backfill_jobs[0].status, 'running');
    return { imported: 402 };
  } });
  assert.equal(result.imported, 402); assert.equal(f.store.qbo_backfill_jobs[0].status, 'completed');
  assert.equal(f.store.qbo_backfill_jobs[0].months_done, 1);
});

test('a failed provider read records failure without claiming completion or leaking its message', async () => {
  const f = fixture();
  await assert.rejects(trackTransactionImport({ db: f.db, businessId: 'a', total: 12, now: () => now, run: async () => { throw Error('private provider details'); } }), /private provider/);
  assert.equal(f.store.qbo_backfill_jobs[0].status, 'failed'); assert.equal(f.store.qbo_backfill_jobs[0].months_done, 0);
  assert.equal(f.store.qbo_backfill_jobs[0].last_error, 'transaction_history_import_failed');
});

test('concurrent import requests reuse the active job without duplicating provider reads', async () => {
  const f = fixture(); let release;
  const pending = new Promise(resolve => { release = resolve; });
  const first = trackTransactionImport({ db: f.db, businessId: 'a', total: 12, now: () => now, run: () => pending });
  await Promise.resolve();
  const second = await trackTransactionImport({ db: f.db, businessId: 'a', total: 12, now: () => now, run: () => assert.fail('duplicate import ran') });
  assert.equal(second.inProgress, true); assert.equal(f.store.qbo_backfill_jobs.length, 1);
  release({ imported: 1 }); await first;
});

test('retry retires an interrupted lease while a long import with a fresh heartbeat remains protected', async () => {
  const f = fixture(); f.store.qbo_backfill_jobs.push(job({ id: 'old', started_at: '2026-12-16T08:00:00Z' }));
  await trackTransactionImport({ db: f.db, businessId: 'a', total: 12, now: () => now, run: async () => ({ imported: 1 }) });
  assert.equal(f.store.qbo_backfill_jobs[0].status, 'failed');
  assert.equal(f.store.qbo_backfill_jobs[1].status, 'completed');
  const active = fixture(); active.store.qbo_backfill_jobs.push(job({ started_at: '2026-12-16T08:00:00Z', result_details: [{ updated_at: now.toISOString() }] }));
  const result = await trackTransactionImport({ db: active.db, businessId: 'a', total: 12, now: () => now, run: () => assert.fail('fresh import was duplicated') });
  assert.equal(result.inProgress, true);
});
