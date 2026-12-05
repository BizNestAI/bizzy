import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildTaxDeductionsLifecycleProjection } from '../src/services/tax/taxDeductionsLifecycleProjection.js';
import { mapDeductionTransactionRow } from '../src/components/Tax/Deductions/deductionsWorkspaceViewModel.js';
import { __taxWorkspaceProjectionTestInternals as internals, buildAndPersistTaxWorkspaceAfterDecision, reconcileTaxWorkspaceProjection } from '../src/services/tax/taxWorkspaceProjection.service.js';
import { TAX_CHANGE_TYPES, shouldEnqueueTaxWorkspace, mapChangeTypeToRecalculationEvent } from '../src/services/tax/taxChangeEvents.js';

function fixture() {
  const rows = JSON.parse(readFileSync(new URL('./fixtures/categoryResolutionRows.json', import.meta.url)));
  const businessId = rows[0].business_id;
  const lifecycle = buildTaxDeductionsLifecycleProjection({ rows: rows.map(r => mapDeductionTransactionRow({ ...r, taxScopeDisposition: 'expense_cogs_in_matrix' })), businessId, taxYear: 2026 });
  const baseline = internals.buildPayload({ overview: {}, lifecycle, businessId, taxYear: 2026, sourceFingerprint: 'a'.repeat(64), generatedAt: '2026-11-01T00:00:00Z' });
  const record = { id: 'before', business_id: businessId, tax_year: 2026, projection_version: 'tax-workspace-v2', status: 'complete', projection_data: baseline, source_fingerprint: baseline.sourceFingerprint, generated_at: baseline.generatedAt };
  let reads = 0;
  const supabase = { store: { tax_workspace_projections: [record] }, from(table) {
    assert.equal(table, 'transaction_tax_classifications', 'save must not scan bank/QBO/detail pages');
    const q = { select() { return this; }, eq() { return this; }, limit() { return this; }, then(resolve) { reads++; return Promise.resolve({ data: rows, error: null }).then(resolve); } };
    return q;
  } };
  return { rows, businessId, baseline, record, supabase, reads: () => reads };
}

test('saved category publishes exact totals, removes its question and gives matrix details a new immutable identity', async () => {
  const f = fixture();
  const group = f.baseline.questionGroups.find(g => g.qboAccountName === 'Entertainment');
  const ids = f.baseline.identityEvidence.questionGroups[group.id];
  for (const row of f.rows.filter(r => ids.includes(r.transaction_id))) Object.assign(row, {
    tax_category: 'entertainment', tax_treatment: { type: 'category_nondeductible_confirmed' }, deductible_percent: 0,
    deductible_amount: 0, deductibility_status: 'nondeductible', classification_status: 'user_confirmed', requires_review: false,
    user_override: true, source: 'user', updated_at: '2026-12-01T22:40:59Z',
  });
  const result = await buildAndPersistTaxWorkspaceAfterDecision({ supabase: f.supabase, businessId: f.businessId, taxYear: 2026 });
  assert.equal(f.reads(), 1);
  assert.notEqual(result.projectionId, 'before');
  assert.notEqual(result.payload.sourceFingerprint, f.baseline.sourceFingerprint);
  assert.equal(result.payload.questionGroups.some(g => g.id === group.id), false);
  assert.equal(result.payload.questionGroupCount, f.baseline.questionGroupCount - 1);
  assert.deepEqual(result.payload.identityEvidence.evaluated, f.baseline.identityEvidence.evaluated);
  const entertainment = result.payload.matrix.find(r => r.categoryKey === 'entertainment');
  assert.ok(entertainment);
  assert.ok(Object.values(entertainment.months).every(m => m.deductibleAmount === 0));
  internals.validatePayload(result.payload);
  const replay = await buildAndPersistTaxWorkspaceAfterDecision({ supabase: f.supabase, businessId: f.businessId, taxYear: 2026 });
  assert.equal(replay.projectionId, result.projectionId, 'same facts reuse the immutable revision');
});

test('publishing rejects sparse or expanded populations instead of freezing incomplete treatment data', async () => {
  for (const change of [rows => rows.pop(), rows => rows.push({ ...rows[0], transaction_id: 'new-source-row' })]) {
    const f = fixture(); change(f.rows);
    await assert.rejects(reconcileTaxWorkspaceProjection({ supabase: f.supabase, record: f.record, businessId: f.businessId, taxYear: 2026, publishDecisionRevision: true }), { code: 'tax_workspace_live_population_mismatch' });
    assert.equal(f.supabase.store.tax_workspace_projections.length, 1);
  }
});

test('only an already-published grouped answer skips duplicate deductions work; liability recalculation remains', () => {
  const type = TAX_CHANGE_TYPES.CLASSIFICATION_OVERRIDDEN;
  assert.equal(shouldEnqueueTaxWorkspace(type), true);
  assert.equal(shouldEnqueueTaxWorkspace(type, { groupedDecision: true }), true);
  assert.equal(shouldEnqueueTaxWorkspace(type, { groupedDecision: true, workspaceProjectionPublished: true }), false);
  assert.equal(shouldEnqueueTaxWorkspace(type, { transactionCategoryException: true, workspaceProjectionPublished: true }), false);
  assert.equal(shouldEnqueueTaxWorkspace(type, { transactionCategoryException: true }), true);
  assert.ok(mapChangeTypeToRecalculationEvent(type));
  assert.equal(shouldEnqueueTaxWorkspace(TAX_CHANGE_TYPES.QBO_TRANSACTION_POSTED, { groupedDecision: true, workspaceProjectionPublished: true }), true);
});
