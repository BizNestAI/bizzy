/* global process */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
process.env.SUPABASE_URL ||= 'http://127.0.0.1:54321';
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test-only';
process.env.STRIPE_MODE = 'test';
const { default: router } = await import('../src/api/tax/taxWorkspace.routes.js');
const BUSINESS = '11111111-1111-4111-8111-111111111111';
const { qboEnvName } = await import('../src/utils/qboEnv.js');
const USER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const handle = router.stack.find(layer => layer.route?.path === '/workspace' && layer.route.methods.get).route.stack[0].handle;

async function request({ schemaError = false, claimedBusiness = BUSINESS, userId = USER, extraStore = {}, year = 2026, overviewOnly = false } = {}) {
  const reads = [];
  const store = { business_profiles: [{ id: BUSINESS, user_id: USER }], business_billing: [{ business_id: BUSINESS, subscription_status_test: 'active' }], tax_workspace_projections: [], tax_history_import_requests: [], ...extraStore };
  const db = { ...(schemaError ? {} : { store }), from(table) {
    reads.push(table);
    let rows = [...(store[table] || [])];
    const result = single => schemaError && table === 'tax_workspace_projections'
      ? { data: null, error: { code: '42P01', message: 'relation tax_workspace_projections does not exist' } }
      : { data: single ? rows[0] || null : rows, error: null };
    return { select() { return this; }, eq(key, value) { rows = rows.filter(row => row[key] === value); return this; },
      in(key, values) { rows = rows.filter(row => values.includes(row[key])); return this; },
      order() { return this; }, limit(count) { rows = rows.slice(0, count); return this; },
      maybeSingle: async () => result(true), then(resolve) { return Promise.resolve(result(false)).then(resolve); } };
  } };
  const req = Object.assign(new EventEmitter(), { body: { year, overviewOnly }, query: { businessId: claimedBusiness, year, projectionVersion: 'tax-workspace-v2' },
    auth: userId ? { userId } : {}, headers: {}, app: { locals: { supabase: db } } });
  const response = { statusCode: 200, set() { return this; }, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
  const handler = overviewOnly ? router.stack.find(layer => layer.route?.path === '/workspace/refresh' && layer.route.methods.post).route.stack[0].handle : handle;
  await handler(req, response);
  return { ...response, reads };
}

test('authorized uninitialized workspace returns HTTP 200 with zero counts and no source scan or write', async () => {
  const res = await request();
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.data.projection.evaluatedTransactionCount, 0);
  assert.equal(res.body.data.projection.initialization.state, 'not_initialized');
  assert.equal(res.body.data.state, 'complete');
  assert.deepEqual(res.reads, ['business_profiles', 'business_profiles']);
});

test('empty workspace does not weaken business access or authentication checks', async () => {
  const unauthorized = await request({ userId: null });
  assert.equal(unauthorized.statusCode, 401);
  const foreign = await request({ claimedBusiness: '22222222-2222-4222-8222-222222222222' });
  assert.equal(foreign.statusCode, 404);
});

test('missing database schema remains a real unavailable response, not a fabricated empty workspace', async () => {
  const res = await request({ schemaError: true });
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.ok, false);
  assert.notEqual(res.body.error, 'projection_unavailable');
});


test('Tax stays refreshing through shared import and classification, then finishes without a write', async () => {
  const year = new Date().getUTCFullYear();
  const shared = { id: 'import-1', business_id: BUSINESS, qbo_env: qboEnvName,
    job_type: 'transaction_history_import', status: 'running', started_at: new Date().toISOString(),
    result_details: [{ stage: 'transactions', completed: 2, total: 8, realm_id: 'realm-a' }] };
  const extraStore = { quickbooks_tokens: [{ business_id: BUSINESS, qbo_env: qboEnvName, realm_id: 'realm-a' }], qbo_backfill_jobs: [shared] };
  const importing = await request({ year, extraStore });
  assert.equal(importing.statusCode, 200);
  assert.equal(importing.body.data.state, 'refreshing');
  assert.equal(importing.body.data.importProgress.stage, 'transactions');
  shared.status = 'completed';
  extraStore.tax_classification_runs = [{ business_id: BUSINESS, tax_year: year, status: 'running' }];
  const classifying = await request({ year, extraStore });
  assert.equal(classifying.body.data.state, 'refreshing');
  assert.equal(classifying.body.data.importProgress.stage, 'tax_classification');
  extraStore.tax_classification_runs[0].status = 'completed';
  const finished = await request({ year, extraStore });
  assert.equal(finished.body.data.state, 'complete');
  assert.equal(finished.body.data.importProgress.active, false);
  assert.equal(finished.body.data.importProgress.errorCode, 'tax_overview_missing');
  assert.deepEqual(finished.reads, ['business_profiles', 'business_profiles']);
});


test('failed classification handoff exposes a safe distinct phase, not a connection diagnosis', async () => {
  const res = await request({extraStore:{tax_history_import_requests:[{business_id:BUSINESS,tax_year:2026,status:'failed',failure_stage:'classification_handoff',error_code:'57014'}]}});
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.data.importProgress.status, 'failed');
  assert.equal(res.body.data.importProgress.stage, 'classification_handoff');
  assert.equal(res.body.data.importProgress.errorCode, '57014');
});


test('a failed downstream classifier is not presented as a completed import', async () => {
  const res = await request({extraStore:{
    tax_history_import_requests:[{business_id:BUSINESS,tax_year:2026,status:'completed',created_at:'2026-12-15T00:00:00Z'}],
    tax_classification_runs:[{business_id:BUSINESS,tax_year:2026,status:'dead_letter',created_at:'2026-12-15T00:01:00Z'}],
  }});
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.data.importProgress.status, 'failed');
  assert.equal(res.body.data.importProgress.stage, 'tax_classification');
});


test('active classifier exposes bounded transaction progress and timing without source scans', async () => {
  const res = await request({extraStore:{tax_classification_runs:[{
    id:'run-a',business_id:BUSINESS,tax_year:2026,status:'running',total_eligible:1395,processed_count:664,
    queued_count:740,attempt_count:3,failed_count:0,started_at:'2026-12-16T01:37:00Z',updated_at:'2026-12-16T02:20:00Z',
  }]}});
  const p = res.body.data.importProgress;
  assert.equal(p.completed,664); assert.equal(p.total,1395); assert.equal(p.unit,'transactions');
  assert.equal(p.attempt,3); assert.equal(p.jobId,'run-a'); assert.equal(p.startedAt,'2026-12-16T01:37:00Z');
  assert.deepEqual(res.reads,['business_profiles','business_profiles']);
});


test('new classification mismatch takes precedence over stale import timeout', async () => {
  const res=await request({extraStore:{
    tax_history_import_requests:[{business_id:BUSINESS,tax_year:2026,status:'failed',error_code:'57014',created_at:'2026-12-16T01:34:00Z'}],
    tax_classification_runs:[{business_id:BUSINESS,tax_year:2026,status:'failed',last_error_code:'candidate_snapshot_mismatch',created_at:'2026-12-16T01:37:00Z'}],
  }});
  assert.equal(res.body.data.importProgress.stage,'tax_classification');
  assert.equal(res.body.data.importProgress.errorCode,'candidate_snapshot_mismatch');
});

test('new completed classification does not revive an old import timeout', async () => {
  const res=await request({extraStore:{
    tax_history_import_requests:[{business_id:BUSINESS,tax_year:2026,status:'failed',error_code:'57014',created_at:'2026-12-16T01:34:00Z'}],
    tax_classification_runs:[{business_id:BUSINESS,tax_year:2026,status:'completed',created_at:'2026-12-16T01:37:00Z'}],
  }});
  assert.equal(res.body.data.importProgress.errorCode,'tax_overview_missing');
});


test('completed classification can queue its missing overview without importing or classifying again', async () => {
  const extraStore={tax_workspace_projection_requests:[],tax_classification_runs:[{id:'finished-run',business_id:BUSINESS,tax_year:2026,status:'review_required'}]};
  const res=await request({overviewOnly:true,extraStore});
  assert.equal(res.statusCode,200,JSON.stringify(res.body));
  assert.equal(res.body.data.workspaceStatus,'queued');
  assert.equal(res.body.data.historyImportQueued,undefined);
  assert.equal(extraStore.tax_workspace_projection_requests.length,1);
});

test('overview-only recovery does not publish while classification is running', async () => {
  const res=await request({overviewOnly:true,extraStore:{tax_classification_runs:[{id:'running',business_id:BUSINESS,tax_year:2026,status:'running'}]}});
  assert.equal(res.statusCode,409);
});

test('projection work is not reported as a new classification run', async () => {
  const res = await request({ year: 2026, extraStore: {
    tax_workspace_projection_requests: [{ business_id: BUSINESS, tax_year: 2026, status: 'processing' }],
  } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.data.importProgress.active, true);
  assert.equal(res.body.data.importProgress.stage, 'tax_overview');
});
