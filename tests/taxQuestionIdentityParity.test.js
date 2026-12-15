import test from 'node:test';
import assert from 'node:assert/strict';
import { mapDeductionTransactionRow } from '../src/components/Tax/Deductions/deductionsWorkspaceViewModel.js';
import { buildTaxDeductionsLifecycleProjection } from '../src/services/tax/taxDeductionsLifecycleProjection.js';
import { __taxWorkspaceProjectionTestInternals as workspace } from '../src/services/tax/taxWorkspaceProjection.service.js';
import { createGroupedDecisionPreview, confirmGroupedDecisionPreview, __testables as preview } from '../src/services/tax/taxGroupedDecisionPreview.service.js';
import { __testables as apply } from '../src/services/tax/taxGroupedDeductionDecision.service.js';

const businessId = '11111111-1111-4111-8111-111111111111';
const actor = { userId: 'reviewer', source: 'user' };
const base = { business_id: businessId, tax_year: 2026, source_qbo_account_id: 'phone', source_qbo_account_name: 'Phone Bill',
  tax_category: 'utilities', tax_treatment: { type: 'business_use_allocation' }, deductibility_status: 'fully_deductible', deductible_percent: 100,
  book_amount: -172, deductible_amount: 172, nondeductible_amount: 0, capitalizable_amount: 0,
  source: 'rule_engine', rule_code: 'user_deduction_decision_phone_bill', rule_version: 'tax-deduction-decision-v1',
  transaction_date: '2026-11-01', updated_at: '2026-12-01T00:00:00Z', requires_review: true, classification_status: 'needs_review',
  user_override: false, cpa_override: false, metadata: {} };
const map = row => mapDeductionTransactionRow({ ...row, taxScopeDisposition: 'expense_cogs_in_matrix' });
function build(rows) {
  const lifecycle = buildTaxDeductionsLifecycleProjection({ rows: rows.map(map), businessId, taxYear: 2026 });
  return workspace.buildPayload({ overview: { projection: { completeness: 'complete' } }, lifecycle, businessId, taxYear: 2026,
    sourceFingerprint: 'source', generatedAt: '2026-12-01T00:00:00Z' });
}

test('every question type resolves the card identity in preview and apply across string/object treatment forms', () => {
  for (const category of ['utilities', 'vehicle_expense', 'business_meals', 'travel_transportation', 'rent_lease', 'unclassified']) {
    for (const status of ['needs_review', 'fully_deductible', 'partially_deductible', 'nondeductible']) {
      for (const treatment of ['business_use_allocation', { type: 'business_use_allocation' }]) {
        const row = { ...base, id: 'classification', transaction_id: 'transaction', tax_category: category,
          deductibility_status: status, tax_treatment: treatment, source_qbo_account_name: category === 'utilities' ? 'Phone Bill' : category };
        const payload = build([row]);
        assert.equal(payload.questionGroups.length, 1);
        const group = payload.questionGroups[0];
        assert.equal(preview.decisionIdentity({ businessId, taxYear: 2026, row }), group.id, `${category}/${status}/${JSON.stringify(treatment)}`);
        assert.equal(apply.isEligibleScopedDecisionRow(row, { taxCategory: category, qboAccountId: 'phone', decisionType: group.decisionType,
          semanticFingerprint: group.semanticFingerprint }, businessId, 2026), true);
      }
    }
  }
});

function fixture() {
  const rows = Array.from({ length: 6 }, (_, i) => ({ ...structuredClone(base), id: `classification-${i}`, transaction_id: `phone-${i}`,
    ...(i < 5 ? { classification_status: 'user_confirmed', user_override: true, requires_review: false, tax_treatment: 'business_use_allocation' } : {}) }));
  const payload = build(rows);
  const record = { id: 'projection', business_id: businessId, tax_year: 2026, projection_version: 'tax-workspace-v2', status: 'complete',
    source_fingerprint: 'source', projection_data: payload };
  const store = { transaction_tax_classifications: rows, tax_workspace_projections: [record], business_profiles: [{ id: businessId }],
    bank_transactions: rows.map(row => ({ id: row.transaction_id, business_id: businessId, date: row.transaction_date,
      signed_amount: row.book_amount, name: 'Wireless service', pending: false, is_archived: false })), tax_grouped_deduction_decision_previews: [] };
  const rpcCalls = [];
  const db = { store, from(table) {
      if (table === "tax_transaction_bank_context") table = "bank_transactions";
    const filters = []; let inserted = null;
    const query = { select() { return this; }, eq(k,v) { filters.push(r => r[k] === v); return this; }, in(k,v) { filters.push(r => v.includes(r[k])); return this; },
      gte(k,v) { filters.push(r => r[k] >= v); return this; }, lte(k,v) { filters.push(r => r[k] <= v); return this; },
      order() { return this; }, range() { return this; }, limit() { return this; }, abortSignal() { return this; },
      insert(row) { inserted = row; return this; }, async maybeSingle() { const r = await this; return { ...r, data: r.data[0] || null }; },
      then(resolve,reject) { if (inserted) { (store[table] ||= []).push(inserted); inserted = null; } return Promise.resolve({ data: (store[table] || []).filter(r => filters.every(fn => fn(r))), error: null }).then(resolve,reject); } };
    return query;
  }, async rpc(name,params) { rpcCalls.push({ name, params }); return { data: { applied_count: 1, classifications: params.p_items }, error: null }; } };
  return { db, rows, payload, rpcCalls };
}

test('Phone Bill with five protected decisions and one unanswered item loads and reaches the normal save RPC for customer and admin', async () => {
  for (const reviewer of [actor, { userId: 'staff', source: 'bizzi_operator', role: 'operator', tenantMode: 'admin_view', businessId, capabilities: ['admin_bookkeeping_write'] }]) {
    const { db, payload, rpcCalls } = fixture();
    const result = await createGroupedDecisionPreview({ supabase: db, businessId, taxYear: 2026, groupId: payload.questionGroups[0].id,
      projectionId: 'projection', sourceFingerprint: 'source', actor: reviewer });
    assert.equal(result.totalGroupCount, 6); assert.equal(result.previouslyReviewedCount, 5); assert.equal(result.actionableCount, 1);
    assert.equal(result.transactions[0].transactionId, 'phone-5');
    assert.equal(result.decisionType, 'business_use_percent');
    assert.equal(result.proposedTreatment.taxTreatment.type, 'business_use_allocation');
    const saved = await confirmGroupedDecisionPreview({ supabase: db, businessId, taxYear: 2026, actor: reviewer,
      input: { previewId: result.previewId, answer: 'business_use_percent', businessUsePercent: 60, idempotencyKey: 'phone-confirm-operation-1' } });
    assert.equal(saved.appliedCount, 1);
    assert.equal(rpcCalls[0].name, 'apply_grouped_tax_deduction_decision_from_preview');
    assert.deepEqual(rpcCalls[0].params.p_target_transaction_ids, ['phone-5']);
    assert.equal(rpcCalls[0].params.p_items[0].deductible_percent, 60);
    assert.equal(rpcCalls[0].params.p_actor_user_id, reviewer.userId);
  }
});

test('same display identity never allows raw treatment changes to bypass the save manifest', async () => {
  const { db, payload, rows, rpcCalls } = fixture();
  const result = await createGroupedDecisionPreview({ supabase: db, businessId, taxYear: 2026, groupId: payload.questionGroups[0].id,
    projectionId: 'projection', sourceFingerprint: 'source', actor });
  rows[5].tax_treatment = { type: 'a_different_treatment' };
  assert.equal(preview.decisionIdentity({ businessId, taxYear: 2026, row: rows[5] }), result.groupId);
  await assert.rejects(confirmGroupedDecisionPreview({ supabase: db, businessId, taxYear: 2026, actor,
    input: { previewId: result.previewId, answer: 'business_use_percent', businessUsePercent: 60, idempotencyKey: 'phone-confirm-operation-2' } }), e => e.code === 'scope_treatment_changed');
  assert.equal(rpcCalls.length, 0);
});
