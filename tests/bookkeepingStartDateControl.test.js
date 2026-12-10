/* global process */
import test from 'node:test';
import assert from 'node:assert/strict';
process.env.SUPABASE_URL ||= 'http://127.0.0.1:54321';
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test-only';
const { createStartDateHandler, validBookkeepingDate } = await import('../src/api/bookkeeping/routes/bookkeeping.startDate.routes.js');
const { rejectAdminViewWrites } = await import('../src/api/_shared/tenantAuth.js');
const { isTransactionInActiveBookkeepingScope } = await import('../src/services/bookkeeping/bookkeepingScope.js');
const response = () => ({ statusCode: 200, set() {}, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } });
test('calendar accepts real dates and rejects impossible dates and clearing', () => {
  for (const d of ['2026-11-31', '2026-02-29', '', null, '12/01/2026']) assert.equal(validBookkeepingDate(d), false);
  for (const d of ['2026-12-01', '2028-02-29']) assert.equal(validBookkeepingDate(d), true);
});
test('save updates only the authorized business and only the cutoff field', async () => {
  const calls = [];
  const db = { from(table) { calls.push(table); return { update(row) { calls.push(row); return this; }, eq(key, id) { calls.push([key, id]); return this; }, select() { return this; }, async single() { return { data: { bookkeeping_start_date: '2026-12-01' } }; } }; } };
  const res = response();
  await createStartDateHandler({ db })({ method: 'PUT', business: { id: 'authorized' }, body: { business_id: 'other', bookkeeping_start_date: '2026-12-01', auto_post_to_quickbooks: true } }, res);
  assert.equal(res.body.bookkeeping_start_date, '2026-12-01');
  assert.deepEqual(calls, ['business_profiles', { bookkeeping_start_date: '2026-12-01' }, ['id', 'authorized']]);
});
test('invalid dates never reach the database', async () => {
  const res = response();
  await createStartDateHandler({ db: { from() { throw Error('must not query'); } } })({ method: 'PUT', business: { id: 'a' }, body: { bookkeeping_start_date: '2026-11-31' } }, res);
  assert.equal(res.statusCode, 400);
});
test('only bookkeeping-capable admin sessions can save a date', () => {
  for (const capabilities of [[], ['admin_bookkeeping_write']]) {
    const req = { method: 'PUT', originalUrl: '/api/bookkeeping/start-date', tenantContext: { mode: 'admin_view', capabilities, businessId: 'a' } };
    let allowed = false;
    const res = response();
    rejectAdminViewWrites()(req, res, () => { allowed = true; });
    assert.equal(allowed, capabilities.length > 0);
    if (allowed) assert.equal(req.adminBookkeepingAccess.action, 'update_bookkeeping_start_date');
  }
});
test('cutoff includes its first day and excludes earlier activity', () => {
  assert.equal(isTransactionInActiveBookkeepingScope({ date: '2026-11-30' }, '2026-12-01'), false);
  assert.equal(isTransactionInActiveBookkeepingScope({ date: '2026-12-01' }, '2026-12-01'), true);
  assert.equal(isTransactionInActiveBookkeepingScope({ date: '2026-12-02' }, '2026-12-01'), true);
});
