import test from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '@supabase/supabase-js';
import { createGroupedDecisionPreview, __testables } from '../src/services/tax/taxGroupedDecisionPreview.service.js';
import { listTaxWorkspaceClassificationSnapshot } from '../src/services/tax/taxClassification.repository.js';
import { listTaxQuestionBankRowsByIds } from '../src/services/tax/taxPostedTransaction.repository.js';

const businessId = '11111111-1111-4111-8111-111111111111';
const rows = Array.from({ length: 1395 }, (_, i) => ({
  business_id: businessId, tax_year: 2026, transaction_id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
  transaction_date: '2026-12-01', book_amount: -10, tax_category: i < 631 ? 'business_meals' : i < 831 ? 'business_travel' : 'supplies',
  source_qbo_account_id: i < 631 ? 'meals' : i < 831 ? 'travel' : 'supplies',
  source_qbo_account_name: i < 631 ? 'Meals' : i < 831 ? 'Travel' : 'Supplies',
  classification_status: 'needs_review', requires_review: true, user_override: false, cpa_override: false,
  deductibility_status: 'partially_deductible', deductible_percent: 50,
  tax_treatment: { type: 'business_purpose_confirmation' }, metadata: {},
}));

function transport({ omitId, wrongBusiness = false } = {}) {
  const calls = [], persisted = [];
  let active = 0, peak = 0;
  const db = createClient('https://example.supabase.co', 'test-key', { global: { fetch: async (input, options) => {
    const url = new URL(input), table = url.pathname.split('/').at(-1);
    calls.push({ table, url });
    assert.equal(url.searchParams.get('business_id'), table === 'tax_grouped_deduction_decision_previews' ? null : `eq.${businessId}`);
    const json = data => new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });
    if (table === 'tax_grouped_deduction_decision_previews') { persisted.push(JSON.parse(options.body)); return json([]); }
    if (table === 'transaction_tax_classifications') {
      const offset = Number(url.searchParams.get('offset') || 0);
      // Simulate the real server's 1,000-row cap even if the client asks for 10,000.
      const limit = Math.min(1000, Number(url.searchParams.get('limit') || 1000));
      return json(rows.slice(offset, offset + limit));
    }
    assert.equal(table, 'tax_transaction_bank_context');
    assert.equal(url.searchParams.get('pending'), 'eq.false');
    assert.equal(url.searchParams.get('is_archived'), 'eq.false');
    assert.equal(url.searchParams.get('date'), 'gte.2026-01-01');
    assert.ok(url.searchParams.getAll('date').includes('lte.2026-12-31'));
    assert.ok(!url.searchParams.get('select').includes('raw'));
    const ids = url.searchParams.get('id').slice(4, -1).split(',');
    assert.ok(ids.length <= 50);
    active++; peak = Math.max(peak, active);
    await new Promise(resolve => setTimeout(resolve, 2));
    active--;
    return json(rows.filter(r => ids.includes(r.transaction_id) && r.transaction_id !== omitId).map((r, i) => ({
      id: r.transaction_id, business_id: wrongBusiness ? 'other-business' : businessId, date: r.transaction_date,
      signed_amount: r.book_amount, name: i % 2 ? 'Historical QuickBooks expense' : 'Bank-backed expense',
    })));
  } } });
  return { db, calls, persisted, peak: () => peak };
}

for (const [index, count] of [[0, 631], [631, 200]]) {
  test(`complete ${count}-member question loads beyond a capped first-year response`, async () => {
    const fixture = transport();
    const groupId = __testables.decisionIdentity({ businessId, taxYear: 2026, row: rows[index] });
    const result = await createGroupedDecisionPreview({ supabase: fixture.db, businessId, taxYear: 2026,
      groupId, actor: { source: 'user', userId: 'owner' } });
    assert.equal(result.transactions.length, count);
    assert.equal(result.actionableCount, count);
    assert.equal(new Set(result.transactions.map(r => r.transactionId)).size, count);
    assert.equal(fixture.calls.filter(c => c.table === 'transaction_tax_classifications').length, 3);
    assert.equal(fixture.persisted.length, 1);
    assert.equal(fixture.persisted[0].actionable_transaction_ids.length, count);
    assert.equal(fixture.peak(), 3);
  });
}
test('workspace snapshot includes all 1,395 classifications using the same bounded pagination', async () => {
  const { db } = transport();
  const result = await listTaxWorkspaceClassificationSnapshot({ supabase: db, businessId, taxYear: 2026 });
  assert.equal(result.rows.length, 1395);
});
for (const options of [{ omitId: rows[0].transaction_id }, { wrongBusiness: true }]) {
  test(`question details fail closed for ${options.omitId ? 'missing source' : 'cross-tenant response'}`, async () => {
    const { db } = transport(options);
    await assert.rejects(listTaxQuestionBankRowsByIds({ supabase: db, businessId, taxYear: 2026,
      transactionIds: rows.slice(0, 200).map(r => r.transaction_id) }), /population is unavailable/);
  });
}
