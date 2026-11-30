/* global process */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { monthlyApprovalEndpoint, monthlyApprovalButtons } from './helpers/monthlyReviewApprovalFlow.js';
process.env.SUPABASE_URL = 'http://127.0.0.1:1';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'local-test-only';
const { resolveInternalStaff } = await import('../src/api/_shared/internalStaffAuth.js');
const ids = { run: '11111111-1111-4111-8111-111111111111', business: '33333333-3333-4333-8333-333333333333' };
function fixture(counts = { pending: 5, needs_review: 0, handled: 0 }, extra = {}) {
  const run = { id: ids.run, business_id: ids.business, review_month: '2026-10-01', status: 'in_progress' };
  const feed = { rows_by_status: Object.fromEntries(Object.entries(counts).map(([status, count]) => [status, Array.from({ length: count }, (_, index) => ({ id: `${status}-${index}`, date: '2026-10-20', amount: -10, final_qbo_account_id: status === 'handled' ? 'Meals' : null }))])) };
  const before = structuredClone(feed); let writes = 0, stamp = null, audit;
  const report = { status: 'published_current', report: { id: 'report', monthly_review_source_snapshot_id: 'snapshot' } };
  const request = monthlyApprovalEndpoint({ run, feed, report, stamp: () => stamp, ...extra, rpc: async (name, args) => {
    assert.equal(name, 'finalize_monthly_admin_review_close'); writes++; audit = args.p_readiness_evidence;
    run.status = 'finalized'; stamp = { status: 'finalized', review_month: run.review_month }; return { data: {} };
  } });
  return { run, feed, before, report, request, buttons: monthlyApprovalButtons({ run, request }), get writes() { return writes; }, get audit() { return audit; } };
}
for (const counts of [{ pending: 5, needs_review: 0, handled: 0 }, { pending: 2, needs_review: 1, handled: 3 }]) {
  test(`actual approval callback/endpoint: ${JSON.stringify(counts)} warning, confirm, stamp, unchanged feeds, replay`, async () => {
    const f = fixture(counts); await f.buttons.approve(); assert.equal(f.writes, 0);
    assert.deepEqual(f.buttons.state.openItems.counts, counts);
    await f.buttons.approve(true); assert.equal(f.writes, 1); assert.equal(f.buttons.state.detail.stamp.status, 'finalized');
    assert.equal(f.audit.open_items_acknowledgement.actor_user_id, '22222222-2222-4222-8222-222222222222');
    assert.ok(f.audit.open_items_acknowledgement.acknowledged_at); assert.equal(f.audit.open_items_acknowledgement.items.length, Object.values(counts).reduce((a,b) => a+b, 0));
    assert.deepEqual(f.feed, f.before); await f.request({ approve_with_open_items: true, open_items_token: 'old' }); assert.equal(f.writes, 1);
  });
}
test('changed membership and same-count changed amount require a new acknowledgement', async () => {
  const f = fixture(); await f.buttons.approve(); const old = f.buttons.state.openItems.token;
  f.feed.rows_by_status.pending[0].amount = -12; await f.buttons.approve(true); assert.equal(f.writes, 0); assert.notEqual(f.buttons.state.openItems.token, old);
  f.feed.rows_by_status.pending.pop(); await f.buttons.approve(true); assert.equal(f.writes, 0); assert.equal(f.buttons.state.openItems.counts.pending, 4);
  await f.buttons.approve(true); assert.equal(f.writes, 1);
});
test('P&L and non-open-item close checks remain enforced', async () => {
  const f = fixture(); await f.buttons.approve(); f.report.status = 'published_outdated'; await f.buttons.approve(true); assert.equal(f.writes, 0); assert.match(f.buttons.state.error, /updated monthly P&L/);
  const blocked = fixture(undefined, { guardExtra: { needs_review: [{ mapping_id: 'missing' }] } }); await blocked.buttons.approve(); await blocked.buttons.approve(true); assert.equal(blocked.writes, 0);
});
test('clean month retains normal approval, and missing/forged acknowledgement cannot waive open items', async () => {
  const f = fixture({ pending: 0, needs_review: 0, handled: 0 }); await f.buttons.approve(); assert.equal(f.writes, 1);
  const blocked = fixture(); assert.equal((await blocked.request({ approve_with_open_items: true, open_items_token: 'forged' })).status, 409); assert.equal(blocked.writes, 0);
});
test('existing month approval authentication and verified staff permissions remain required', async () => {
  await assert.rejects(resolveInternalStaff({ req: {} }), /Authentication/);
  await assert.rejects(resolveInternalStaff({ req: { user: { id: 'customer' } }, supabase: { from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null }) }) }) }) } }), /Internal staff/);
  const route = fs.readFileSync('src/api/admin/monthlyReview.routes.js', 'utf8');
  assert.ok(route.indexOf('router.use(requireAuth)') < route.indexOf('router.post("/runs/:runId/finalize"'));
  assert.ok(route.indexOf('router.use(requireInternalRole(MONTHLY_REVIEW_STAFF_ROLES))') < route.indexOf('router.post("/runs/:runId/finalize"'));
});

test('double clicks use the existing submission guard and business/month tokens cannot cross-apply', async () => {
  const f = fixture(); await f.buttons.approve();
  await Promise.all([f.buttons.approve(true), f.buttons.approve(true)]); assert.equal(f.writes, 1);
  const other = fixture(); const warning = await other.request();
  other.run.business_id = '44444444-4444-4444-8444-444444444444';
  assert.equal((await other.request({ approve_with_open_items: true, open_items_token: warning.body.open_items.token })).status, 409);
  assert.equal(other.writes, 0);
});
