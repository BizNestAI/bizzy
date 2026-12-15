/* global process */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
process.env.SUPABASE_URL ||= 'http://127.0.0.1:54321';
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test-only';
process.env.STRIPE_MODE = 'test';
const { default: router } = await import('../src/api/tax/taxWorkspace.routes.js');
const BUSINESS = '11111111-1111-4111-8111-111111111111';
const USER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const handle = router.stack.find(layer => layer.route?.path === '/workspace' && layer.route.methods.get).route.stack[0].handle;

async function request({ schemaError = false, claimedBusiness = BUSINESS, userId = USER } = {}) {
  const reads = [];
  const store = { business_profiles: [{ id: BUSINESS, user_id: USER }], business_billing: [{ business_id: BUSINESS, subscription_status_test: 'active' }], tax_workspace_projections: [], tax_history_import_requests: [] };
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
  const req = Object.assign(new EventEmitter(), { query: { businessId: claimedBusiness, year: 2026, projectionVersion: 'tax-workspace-v2' },
    auth: userId ? { userId } : {}, headers: {}, app: { locals: { supabase: db } } });
  const response = { statusCode: 200, set() { return this; }, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
  await handle(req, response);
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
