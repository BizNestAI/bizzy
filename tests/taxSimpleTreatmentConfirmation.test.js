import test from 'node:test';
import assert from 'node:assert/strict';
import { canConfirmSimpleTaxTreatment } from '../src/services/tax/taxSimpleTreatmentConfirmation.js';
import { previewAdminTaxTreatment, confirmAdminTaxTreatment } from '../src/services/tax/taxClassificationOverride.service.js';
import { mapDeductionTransactionRow } from '../src/components/Tax/Deductions/deductionsWorkspaceViewModel.js';
import { safeTaxTransactionSummary } from '../src/services/tax/taxDeductionsApi.service.js';
import { taxActionOwnerForRow } from '../src/services/tax/taxDeductionsLifecycleProjection.js';
import { countTaxTransactionTabs } from '../src/services/tax/taxTransactionTabs.js';
import { rejectAdminViewWrites } from '../src/api/_shared/tenantAuth.js';

const businessId = '11111111-1111-4111-8111-111111111111';
const actor = { userId: 'staff', businessId, tenantMode: 'admin_view', role: 'operator', source: 'bizzi_operator', capabilities: ['admin_bookkeeping_write'] };
const base = { id: 'classification', transaction_id: 'transaction', business_id: businessId, tax_year: 2026,
  classification_status: 'needs_review', tax_category: 'supplies', deductibility_status: 'fully_deductible',
  deductible_percent: 100, book_amount: -7, deductible_amount: 7, nondeductible_amount: 0, capitalizable_amount: 0,
  tax_treatment: { type: 'ordinary_expense' }, source_qbo_account_id: 'supplies-account', rule_code: 'generic_supplies_review_gl_v3',
  source: 'rule_engine', requires_review: true, updated_at: '2026-12-02T00:00:00Z', metadata: {} };

function database(row = structuredClone(base)) {
  const calls = [];
  return { calls, row, from(table) {
    assert.equal(table, 'transaction_tax_classifications');
    const filters = {};
    return { select() { return this; }, eq(k, v) { filters[k] = v; return this; }, async maybeSingle() {
      assert.equal(filters.business_id, businessId); assert.equal(filters.tax_year, 2026);
      assert.equal(filters.transaction_id, 'transaction'); return { data: row, error: null };
    } };
  }, async rpc(name, payload) {
    calls.push({ name, payload });
    const item = payload.p_items[0];
    assert.equal(item.expected_updated_at, row.updated_at);
    Object.assign(row, item, { updated_at: '2026-12-02T01:00:00Z', requires_review: false });
    return { data: { updated: 1 }, error: null };
  } };
}
const args = supabase => ({ supabase, businessId, taxYear: 2026, transactionId: 'transaction', actor });

test('public transaction → view model retains scope and all 23 supported proposals reach Estimated', () => {
  const source = { transactionId: 'transaction', signedAmount: -7, taxScopeDisposition: 'expense_cogs_in_matrix' };
  const rows = Array.from({ length: 23 }, (_, i) => {
    const raw = { ...base, tax_category: i === 22 ? 'software_subscriptions' : 'supplies' };
    const row = mapDeductionTransactionRow(safeTaxTransactionSummary(source, raw));
    assert.equal(row.taxScopeDisposition, 'expense_cogs_in_matrix');
    row.actionOwner = taxActionOwnerForRow(row);
    assert.equal(row.actionOwner, 'none'); return row;
  });
  assert.equal(countTaxTransactionTabs(rows).auto_classified, 23);
  assert.equal(countTaxTransactionTabs(rows).follow_up, 0);
  const conflict = { ...rows[0], actionOwner: undefined, warnings: ['source_conflict'] };
  assert.equal(countTaxTransactionTabs([conflict]).follow_up, 1);
  assert.equal(countTaxTransactionTabs([{ ...rows[0], raw: {}, taxScopeDisposition: null, actionOwner: undefined }]).follow_up, 1);
  assert.equal(countTaxTransactionTabs([{ ...rows[0], status: 'bizzi_operator_confirmed', requiresReview: false }]).reviewed, 1);
  assert.equal(countTaxTransactionTabs([{ ...rows[0], taxCategory: 'business_meals', actionOwner: undefined }]).needs_answer, 1);
});

test('a write conflict detected under the database lock returns a reloadable stale-preview error', async () => {
  const db = database();
  db.rpc = async () => ({ data: null, error: { code: '40001', message: 'operator_decision_scope_changed' } });
  await assert.rejects(confirmAdminTaxTreatment({ ...args(db), expectedUpdatedAt: base.updated_at, reason: 'Reviewed the business receipt.' }),
    error => error.status === 409 && error.code === 'tax_treatment_preview_stale');
});

test('admin current-treatment preview and confirmation use exact scope, staff authority, and audit reason', async () => {
  const db = database();
  const preview = await previewAdminTaxTreatment(args(db));
  assert.equal(preview.deductibleAmount, 7);
  await confirmAdminTaxTreatment({ ...args(db), expectedUpdatedAt: preview.expectedUpdatedAt, reason: 'Receipt supports business supplies.' });
  assert.equal(db.calls.length, 1);
  const { name, payload } = db.calls[0];
  assert.equal(name, 'apply_bizzi_operator_tax_decision');
  assert.equal(payload.p_actor_user_id, 'staff');
  assert.equal(payload.p_actor_authority, 'bizzi_operator');
  assert.deepEqual(payload.p_expected_population_transaction_ids, ['transaction']);
  assert.equal(payload.p_scope.scope_type, 'exact_transactions');
  assert.equal(payload.p_items[0].classification_status, 'bizzi_operator_confirmed');
  assert.equal(payload.p_items[0].deductible_amount, 7);
  assert.equal(payload.p_items[0].metadata.operator_reason, 'Receipt supports business supplies.');
  assert.deepEqual(payload.p_rule, {}); // No future defaults or global mapping changes.
  assert.equal(countTaxTransactionTabs([mapDeductionTransactionRow(db.row)]).reviewed, 1);
});

test('customer, read-only admin and different-business requests cannot preview or confirm', async () => {
  for (const patch of [{ tenantMode: 'customer' }, { capabilities: [] }, { businessId: 'other' }, { role: 'user' }, { userId: null }]) {
    for (const fn of [previewAdminTaxTreatment, confirmAdminTaxTreatment]) {
      await assert.rejects(fn({ ...args({ from() { assert.fail('unauthorized read'); } }), actor: { ...actor, ...patch } }), error => error.status === 403);
    }
  }
  for (const capabilities of [[], ['admin_bookkeeping_write']]) {
    const req = { method: 'POST', originalUrl: '/api/tax/classifications/transaction/admin-confirm', tenantContext: { mode: 'admin_view', capabilities } };
    let allowed = false;
    const res = { status() { return this; }, json() {} };
    rejectAdminViewWrites()(req, res, () => { allowed = true; });
    assert.equal(allowed, capabilities.length > 0);
  }
});

test('stale or missing preview, invalid reason and dedicated/protected treatments never write', async () => {
  for (const patch of [{ expectedUpdatedAt: null }, { expectedUpdatedAt: 'old' }, { reason: 'short' }]) {
    const db = database();
    await assert.rejects(confirmAdminTaxTreatment({ ...args(db), expectedUpdatedAt: base.updated_at, reason: 'Reviewed supporting receipt.', ...patch }));
    assert.equal(db.calls.length, 0);
  }
  for (const patch of [{ tax_category: 'vehicle_expense' }, { tax_category: 'business_meals' }, { tax_category: 'unresolved' },
    { user_override: true }, { cpa_override: true }, { classification_status: 'bizzi_operator_confirmed' },
    { metadata: { tax_classification_stale: true } }, { metadata: { auto_blocking_warnings: ['source_conflict'] } },
    { warnings: ['source_conflict'] }, { rule_code: null }, { source_qbo_account_id: null }]) {
    const row = { ...base, ...patch }; const db = database(row);
    assert.equal(canConfirmSimpleTaxTreatment(row), false);
    await assert.rejects(previewAdminTaxTreatment(args(db)));
    assert.equal(db.calls.length, 0);
  }
});
