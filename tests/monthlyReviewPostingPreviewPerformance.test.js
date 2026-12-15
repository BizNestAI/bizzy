import test from 'node:test';
import assert from 'node:assert/strict';
import { buildMonthlyReviewPostingPreview } from '../src/services/bookkeeping/monthlyReviewPostingPreviewService.js';
import { buildCanonicalPostingPreviewFromRows } from '../src/services/bookkeeping/canonicalPostingCompiler.js';

function fixture({ direction = 'OUTFLOW', candidateCount = 0 } = {}) {
  const calls = [], bank = { id: 'txn', business_id: 'business', date: '2026-11-23', amount: direction === 'INFLOW' ? 475 : -13.3,
    direction, plaid_account_id: 'checking', pending: false };
  const candidates = Array.from({ length: candidateCount }, (_, n) => ({ qbo_txn_id: `candidate-${n}`, qbo_txn_type: 'Purchase', amount: 13.3 }));
  const cat = { business_id: 'business', transaction_id: 'txn', status: 'approved', updated_at: '2026-12-15T00:00:00Z',
    final_qbo_account_id: '82', final_qbo_account_name: 'Selected account', post_error: 'match_check_unavailable',
    meta: { qbo_duplicate_candidates: candidates } };
  const rows = { transaction_categorizations: cat, bank_transactions: bank, qbo_posted_transactions: null,
    bookkeeping_posting_jobs: null, bookkeeping_interactive_posting_commands: [], bank_qbo_matches: [],
    quickbooks_tokens: { realm_id: 'realm', qbo_env: 'production' }, qbo_accounts_cache: { qbo_account_id: '82', name: 'Selected account', active: true, account_type: direction === 'INFLOW' ? 'Income' : 'Expense' },
    plaid_qbo_account_mappings: { qbo_account_id: 'bank', qbo_account_name: 'Checking Account', qbo_account_type: 'Bank' } };
  const db = {
    from(table) {
      const call = { table, filters: [] }; calls.push(call);
      const query = {
        select() { return query; }, order() { return query; }, limit() { return query; }, contains() { return query; },
        eq(field, value) { call.filters.push([field, value]); return query; },
        in(field, values) { call.batch = [field, values]; return query; },
        single() { return Promise.resolve({ data: rows[table] }); },
        maybeSingle() { return Promise.resolve({ data: rows[table] }); },
        then(resolve, reject) {
          return Promise.resolve({ data: call.batch ? call.batch[1].flatMap((id, n) => [
            { qbo_txn_id: id, transaction_id: `other-${n}` },
            ...(n === 0 ? [{ qbo_txn_id: id, transaction_id: 'ambiguous-owner' }] : []),
          ]) : rows[table] }).then(resolve, reject);
        },
      };
      return query;
    },
    async rpc(name) {
      calls.push({ rpc: name });
      if (name === 'prepare_monthly_review_categorized_posting') {
        assert.ok(calls.some(c => c.table === 'quickbooks_tokens'), 'Compilation starts before match inspection finishes');
        return { data: { recoverable: true } };
      }
      assert.equal(name, 'canonical_posting_eligibility');
      return { data: { reason: null } };
    },
  };
  return { db, calls, bank, cat };
}

for (const direction of ['OUTFLOW', 'INFLOW']) {
  test(`${direction} preview reads its source once and still validates the selected account`, async () => {
    const f = fixture({ direction });
    const preview = await buildMonthlyReviewPostingPreview({ db: f.db, businessId: 'business', transactionId: 'txn' });
    assert.equal(preview.entity_type, direction === 'INFLOW' ? 'Deposit' : 'Purchase');
    assert.equal(preview.approved_final_account_id, '82');
    assert.equal(preview.line_gl_account.id, '82');
    assert.equal(preview.recovery.action, 'retry');
    for (const table of ['transaction_categorizations', 'bank_transactions']) assert.equal(f.calls.filter(c => c.table === table).length, 1);
    assert.equal(f.calls.filter(c => c.rpc === 'canonical_posting_eligibility').length, 1);
    assert.equal(f.calls.filter(c => c.table === 'qbo_accounts_cache').length, 1);
    f.cat.final_qbo_account_id = 'different-account';
    const changed = await buildMonthlyReviewPostingPreview({ db: f.db, businessId: 'business', transactionId: 'txn' });
    assert.notEqual(changed.preview_token, preview.preview_token, 'Fresh requests revalidate changed accounting authority');
    assert.equal(changed.recovery.clear_superseded_match, true);
    assert.match(changed.recovery.detail || '', /^$/);
    assert.equal(changed.recovery.action, 'choose_account');
  });
}

test('candidate ownership uses one scoped batch while preserving ambiguous ownership', async () => {
  const f = fixture({ candidateCount: 20 });
  const preview = await buildMonthlyReviewPostingPreview({ db: f.db, businessId: 'business', transactionId: 'txn' });
  const batches = f.calls.filter(c => c.batch);
  assert.equal(batches.length, 1);
  assert.equal(batches[0].batch[1].length, 20);
  assert.ok(batches[0].filters.some(([k, v]) => k === 'business_id' && v === 'business'));
  assert.ok(batches[0].filters.some(([k, v]) => k === 'qbo_env' && v === 'production'));
  assert.equal(preview.candidates[0].owner_ambiguous, true);
  assert.equal(preview.candidates[0].conflict_transaction_id, null);
  assert.equal(preview.candidates[1].conflict_transaction_id, 'other-1');
});

test('request-local compilation rejects rows belonging to another source or tenant', async () => {
  const f = fixture();
  await assert.rejects(() => buildCanonicalPostingPreviewFromRows({ db: f.db, businessId: 'another-business', transactionId: 'txn', item: f.cat, bankTransaction: f.bank }), { code: 'posting_preview_scope_mismatch' });
  assert.equal(f.calls.length, 0);
});
