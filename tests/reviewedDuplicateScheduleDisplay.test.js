/* global process */
import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveQboPostingLifecycle, postingLeaseAttention, formatQboPostingSchedule } from '../src/services/bookkeeping/qboPostingLifecycle.js';
process.env.SUPABASE_URL ||= 'http://127.0.0.1:1';
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'synthetic';
const due = '2026-12-08T23:45:03.241Z';
const row = {
  id: 'charge', business_id: 'business', status: 'failed', posting_status: 'posting_failed',
  post_error: null, post_after: due, last_post_attempt_at: '2026-12-06T05:14:48Z',
  meta: { safe_to_auto_post: true, possible_qbo_duplicate: false, posting_in_progress: false, next_post_attempt_at: due },
  posting_job: { id: 'job', transaction_id: 'charge', state: 'retry_scheduled', scheduled_at: due, next_attempt_at: due, blocking_code: null, last_error_code: null },
};
const nowMs = Date.parse('2026-12-07T23:57:00Z');
test('a current durable retry schedule outranks historical failed categorization in the shared badge', () => {
  assert.equal(postingLeaseAttention(row, nowMs), null);
  const lifecycle = deriveQboPostingLifecycle(row, { nowMs });
  assert.equal(lifecycle.key, 'retry_scheduled');
  assert.match(lifecycle.label, /Dec 8/);
  assert.equal(deriveQboPostingLifecycle({ ...row, qbo_txn_id: 'receipt' }).key, 'posted');
});
test('a schedule never hides a new failure, ambiguity, blocking job or inconsistent timestamp', () => {
  for (const changed of [
    { ...row, post_error: 'qbo_authorization_expired' },
    { ...row, meta: { ...row.meta, ambiguous_provider_outcome: true } },
    { ...row, posting_job: { ...row.posting_job, state: 'blocked', blocking_code: 'missing_source_qbo_account' } },
    { ...row, meta: { ...row.meta, qbo_write_may_have_occurred: true } },
    { ...row, posting_job: null },
    { ...row, posting_job: { ...row.posting_job, last_error_code: 'qbo_authorization_expired' } },
    { ...row, post_after: null },
    { ...row, post_after: '2026-12-09T23:45:03Z' },
  ]) assert.ok(postingLeaseAttention(changed, nowMs), JSON.stringify(changed));
});
test('the shared customer/admin feed attaches the retry timestamp after duplicate confirmation', async () => {
  const { fetchBookkeepingTransactions } = await import('../src/services/bookkeeping/bookkeepingTransactionFeedService.js');
  const db = {
    async rpc(name) {
      return { data: name === 'canonical_posting_eligibility' ? { reason: null, entity_type: 'Purchase' } : [{
        id: row.id, date: '2026-12-03', name: 'Micromart', amount: -5.4, direction: 'OUTFLOW', pending: false,
        total_count: 1, cat_status: row.status, cat_meta: row.meta, post_after: row.post_after,
        post_error: null, last_post_attempt_at: row.last_post_attempt_at, final_qbo_account_id: 'meals',
      }], error: null };
    },
    from(table) {
      const q = { select() { return q; }, eq() { return q; }, in() { return q; }, not() { return q; }, order() { return q; }, limit() { return q; },
        async maybeSingle() { return { data: null, error: null }; },
        then(resolve) { return Promise.resolve({ data: table === 'bookkeeping_posting_jobs' ? [row.posting_job] : [], error: null }).then(resolve); },
      }; return q;
    },
  };
  const feed = await fetchBookkeepingTransactions({ db, businessId: row.business_id, statusFilter: 'handled', rangeStart: '2026-12-01', rangeEnd: '2027-01-01' });
  assert.equal(feed.rows.length, 1);
  assert.equal(feed.rows[0].post_after, due);
  assert.equal(feed.rows[0].qbo_posting_lifecycle.key, 'retry_scheduled');
  assert.match(feed.rows[0].qbo_posting_lifecycle.label, /Dec 8/);
});

test('retry and ordinary posting schedules have identical badge text and tone in the viewer timezone', () => {
  const retry = formatQboPostingSchedule(row, { nowMs });
  const ordinary = formatQboPostingSchedule({ status: 'auto_approved', final_qbo_account_id: 'meals', post_after: due }, { nowMs });
  assert.deepEqual(retry, ordinary);
  assert.equal(retry.key, 'scheduled');
  assert.equal(retry.tone, 'neutral');
  assert.equal(retry.label, new Date(due).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }));
  const fromServer = formatQboPostingSchedule({ ...row, qbo_posting_lifecycle: { key: 'retry_scheduled', label: 'Retry scheduled for SERVER TIME', tone: 'warning' } }, { nowMs });
  assert.deepEqual(fromServer, ordinary, 'server-rendered text cannot change the browser timestamp format');
});
