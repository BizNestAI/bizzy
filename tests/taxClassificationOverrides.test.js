import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { computeClassificationAmounts } from "../src/services/tax/taxClassificationAmounts.js";
import {
  applyClassificationOverride,
  changeTransactionTaxCategory,
  bulkApplyClassificationOverrides,
  confirmClassification,
  excludeTransactionFromTax,
  moveClassificationsToTaxReview,
  restoreExcludedTransaction,
} from "../src/services/tax/taxClassificationOverride.service.js";
import {
  createOrUpdateReviewTaskForClassification,
  getTaxReviewQueueSummary,
} from "../src/services/tax/taxClassificationReview.service.js";
import { classifyPostedTransaction } from "../src/services/tax/taxClassificationEngine.js";
import { mapChangeTypeToRecalculationEvent, TAX_CHANGE_TYPES } from "../src/services/tax/taxChangeEvents.js";

const BUSINESS_ID = "11111111-1111-4111-8111-111111111111";

test('transaction category changes move only the selected expense and recalculate matrix totals for customer and admin', async () => {
  const { __taxWorkspaceProjectionTestInternals: projection } = await import('../src/services/tax/taxWorkspaceProjection.service.js');
  const { buildTaxDeductionsLifecycleProjection } = await import('../src/services/tax/taxDeductionsLifecycleProjection.js');
  const { mapDeductionTransactionRow } = await import('../src/components/Tax/Deductions/deductionsWorkspaceViewModel.js');
  for (const reviewer of [actor(), actor({ role: 'admin', source: 'bizzi_operator' })]) {
    const original = classification({ tax_category: 'supplies', deductible_percent: 100, deductible_amount: 100, deductibility_status: 'fully_deductible', classification_status: 'auto_classified', requires_review: false });
    const other = { ...original, id: 'class-2', transaction_id: 'txn-2' };
    const supabase = makeSupabase(baseStore({ transaction_tax_classifications: [original, other] }));
    const matrix = () => projection.buildPayload({ businessId: BUSINESS_ID, taxYear: 2026, sourceFingerprint: 'test', generatedAt: '2026-03-16', overview: {},
      lifecycle: buildTaxDeductionsLifecycleProjection({ businessId: BUSINESS_ID, taxYear: 2026,
        rows: supabase.store.transaction_tax_classifications.map(row => mapDeductionTransactionRow({ ...row, taxScopeDisposition: 'expense_cogs_in_matrix' })) }),
    });
    const before = matrix();
    const result = await changeTransactionTaxCategory({ supabase, businessId: BUSINESS_ID, taxYear: 2026, transactionId: 'txn-1', actor: reviewer,
      input: { taxCategory: 'business_meals', businessPurposeConfirmed: true, expectedUpdatedAt: 'old', deductiblePercent: 100, createBusinessRule: true } });
    const after = matrix();
    assert.equal(result.classification.deductible_amount, 50);
    assert.equal(result.classification.tax_category, 'business_meals');
    assert.equal(after.matrix.find(row => row.categoryKey === 'supplies').transactionCount, 1);
    assert.equal(after.matrix.find(row => row.categoryKey === 'business_meals').transactionCount, 1);
    assert.equal(before.estimatedDeductibleAmount - after.estimatedDeductibleAmount, 50);
    assert.equal(after.matrixIncludedCount, before.matrixIncludedCount);
    assert.deepEqual(supabase.store.transaction_tax_classifications[1], other);
    assert.equal(supabase.store.tax_deduction_rules.length, 0);
    assert.equal(supabase.store.tax_classification_overrides.length, 1);
  }
});

test('transaction category changes retain stale-write and protected-decision checks', async () => {
  for (const [patch, input, code] of [
    [{}, { expectedUpdatedAt: 'stale' }, 'classification_conflict'],
    [{}, { expectedUpdatedAt: null }, 'classification_revision_required'],
    [{ cpa_override: true, classification_status: 'cpa_confirmed' }, {}, 'confirmed_authority_protected'],
    [{ tax_category: 'vehicle_expense' }, {}, 'vehicle_change_requires_preview'],
    [{ tax_category: 'income' }, {}, 'transaction_outside_deductions'],
  ]) {
    const supabase = makeSupabase(baseStore({ transaction_tax_classifications: [classification(patch)] }));
    await assert.rejects(() => changeTransactionTaxCategory({ supabase, businessId: BUSINESS_ID, taxYear: 2026, transactionId: 'txn-1', actor: actor(),
      input: { taxCategory: 'supplies', businessPurposeConfirmed: true, expectedUpdatedAt: 'old', ...input } }), error => error.code === code);
    assert.equal(supabase.store.tax_classification_overrides.length, 0);
  }
});
const TAX_REVIEW_HOLDING_MIGRATION = "supabase/migrations/20261008_tax_review_holding_state.sql";
const TAX_REVIEW_HOLDING_PREFLIGHT = "scripts/tax/tax_review_holding_preflight.sql";
const TAX_REVIEW_HOLDING_POSTCHECK = "scripts/tax/tax_review_holding_post_migration_verification.sql";

test("override inserts immutable history and recomputes partial deduction amounts", async () => {
  const supabase = makeSupabase(baseStore());
  const updated = await applyClassificationOverride({
    supabase,
    businessId: BUSINESS_ID,
    taxYear: 2026,
    transactionId: "txn-1",
    input: {
      taxCategory: "meals",
      deductibilityStatus: "partially_deductible",
      deductiblePercent: 50,
      taxTreatment: { type: "ordinary_expense" },
      reason: "Business meal with receipt.",
      expectedUpdatedAt: "old",
    },
    actor: actor(),
  });
  assert.equal(updated.classification.tax_category, "meals");
  assert.equal(updated.classification.deductible_amount, 50);
  assert.equal(updated.classification.nondeductible_amount, 50);
  assert.equal(supabase.store.tax_classification_overrides.length, 1);
  assert.equal(supabase.store.tax_classification_overrides[0].previous_values.tax_category, "unclassified");
  assert.equal(supabase.store.tax_classification_overrides[0].new_values.tax_category, "meals");
});

test("classification override preserves prior runs and maps to recalculation for a new immutable run", async () => {
  const supabase = makeSupabase(baseStore({
    tax_calculation_runs: [{ id: "old-run", business_id: BUSINESS_ID, tax_year: 2026, status: "completed", estimated_total_tax: 1000 }],
    tax_calculation_workpaper_lines: [{ run_id: "old-run", code: "deductions:category:meals", amount: 0 }],
  }));
  await applyClassificationOverride({
    supabase,
    businessId: BUSINESS_ID,
    taxYear: 2026,
    transactionId: "txn-1",
    input: {
      taxCategory: "meals",
      deductibilityStatus: "partially_deductible",
      deductiblePercent: 50,
      taxTreatment: { type: "ordinary_expense" },
      reason: "Business meal with receipt.",
      expectedUpdatedAt: "old",
    },
    actor: actor(),
  });

  assert.equal(supabase.store.tax_calculation_runs.length, 1);
  assert.equal(supabase.store.tax_calculation_runs[0].id, "old-run");
  assert.equal(supabase.store.tax_calculation_workpaper_lines[0].amount, 0);
  assert.equal(
    mapChangeTypeToRecalculationEvent(TAX_CHANGE_TYPES.CLASSIFICATION_OVERRIDDEN),
    "transaction_classification_overridden"
  );
});

test("amount helper handles capitalizable, balance-sheet, and excluded consistently", () => {
  assert.deepEqual(
    computeClassificationAmounts({ signedAmount: -100, direction: "OUTFLOW", deductibilityStatus: "capitalizable", deductiblePercent: 100 }),
    { bookAmount: -100, deductibleAmount: 0, nondeductibleAmount: 0, capitalizableAmount: 100, deductiblePercent: 0 }
  );
  assert.deepEqual(
    computeClassificationAmounts({ signedAmount: -100, direction: "OUTFLOW", deductibilityStatus: "balance_sheet", deductiblePercent: 100 }),
    { bookAmount: -100, deductibleAmount: 0, nondeductibleAmount: 0, capitalizableAmount: 0, deductiblePercent: 0 }
  );
  assert.deepEqual(
    computeClassificationAmounts({ signedAmount: -100, direction: "OUTFLOW", deductibilityStatus: "excluded", deductiblePercent: 100, taxCategory: "excluded" }),
    { bookAmount: -100, deductibleAmount: 0, nondeductibleAmount: 0, capitalizableAmount: 0, deductiblePercent: 100 }
  );
});

test("ordinary user cannot claim CPA confirmation and confirmed changes require reason", async () => {
  const supabase = makeSupabase(baseStore());
  await assert.rejects(
    () => confirmClassification({ supabase, businessId: BUSINESS_ID, taxYear: 2026, transactionId: "txn-1", actor: actor(), confirmationType: "cpa" }),
    (err) => err.code === "business_access_denied"
  );
  supabase.store.transaction_tax_classifications[0].classification_status = "user_confirmed";
  await assert.rejects(
    () => applyClassificationOverride({
      supabase,
      businessId: BUSINESS_ID,
      taxYear: 2026,
      transactionId: "txn-1",
      input: { taxCategory: "office_expense", deductibilityStatus: "fully_deductible" },
      actor: actor(),
    }),
    (err) => err.code === "override_reason_required"
  );
});

test("lower-trust engine rerun cannot overwrite confirmed override", async () => {
  const supabase = makeSupabase(baseStore({
    transaction_tax_classifications: [classification({ classification_status: "user_confirmed", tax_category: "meals" })],
    tax_deduction_rules: [rule({ tax_category: "bank_fees", bookkeeping_category: "Fees" })],
  }));
  const out = await classifyPostedTransaction({ supabase, businessId: BUSINESS_ID, taxYear: 2026, transactionId: "txn-1" });
  assert.equal(out.skipped, true);
  assert.equal(out.classification.tax_category, "meals");
});

test("exclusion and restore update status conservatively", async () => {
  const supabase = makeSupabase(baseStore());
  const excluded = await excludeTransactionFromTax({ supabase, businessId: BUSINESS_ID, taxYear: 2026, transactionId: "txn-1", reason: "Personal transaction.", actor: actor() });
  assert.equal(excluded.classification_status, "excluded");
  assert.equal(excluded.deductible_amount, 0);
  const restored = await restoreExcludedTransaction({ supabase, businessId: BUSINESS_ID, taxYear: 2026, transactionId: "txn-1", actor: actor() });
  assert.equal(restored.classification_status, "needs_review");
  assert.equal(restored.tax_category, "unclassified");
});

test("business rule is created only when requested and unsafe merchant-only rule is rejected", async () => {
  const supabase = makeSupabase(baseStore());
  await applyClassificationOverride({
    supabase,
    businessId: BUSINESS_ID,
    taxYear: 2026,
    transactionId: "txn-1",
    input: { taxCategory: "office_expense", deductibilityStatus: "fully_deductible", reason: "Office supplies." },
    actor: actor(),
  });
  assert.equal(supabase.store.tax_deduction_rules.length, 0);

  await assert.rejects(
    () => applyClassificationOverride({
      supabase,
      businessId: BUSINESS_ID,
      taxYear: 2026,
      transactionId: "txn-1",
      input: {
        taxCategory: "office_expense",
        deductibilityStatus: "fully_deductible",
        reason: "Create merchant rule.",
        createBusinessRule: true,
        businessRuleOptions: { matchType: "merchant_entity" },
      },
      actor: actor(),
    }),
    (err) => err.code === "unsafe_business_rule"
  );

  const withRule = makeSupabase(baseStore({ bank_transactions: [bankTxn({ merchant_entity_id: "merchant-1" })] }));
  await applyClassificationOverride({
    supabase: withRule,
    businessId: BUSINESS_ID,
    taxYear: 2026,
    transactionId: "txn-1",
    input: {
      taxCategory: "office_expense",
      deductibilityStatus: "fully_deductible",
      reason: "Safe account rule.",
      createBusinessRule: true,
      businessRuleOptions: { matchType: "bookkeeping_category", ruleCode: "biz_office" },
    },
    actor: actor(),
  });
  assert.equal(withRule.store.tax_deduction_rules.length, 1);
  assert.equal(withRule.store.tax_deduction_rules[0].default_deductible_percent, 100);
});

test("duplicate review tasks are not created", async () => {
  const supabase = makeSupabase(baseStore());
  await createOrUpdateReviewTaskForClassification({ supabase, businessId: BUSINESS_ID, taxYear: 2026, classification: supabase.store.transaction_tax_classifications[0] });
  await createOrUpdateReviewTaskForClassification({ supabase, businessId: BUSINESS_ID, taxYear: 2026, classification: supabase.store.transaction_tax_classifications[0] });
  assert.equal(supabase.store.tax_review_tasks.length, 1);
  const summary = await getTaxReviewQueueSummary({ supabase, businessId: BUSINESS_ID, taxYear: 2026 });
  assert.equal(summary.needsReviewCount, 1);
});

test("review summary pages large queues instead of requesting one unbounded response", async () => {
  const reviewRows = Array.from({ length: 423 }, (_, index) => classification({
    id: `class-${index + 1}`,
    transaction_id: `txn-${index + 1}`,
    metadata: index % 2 === 0 ? { warnings: ["missing_qbo_account"] } : {},
  }));
  const supabase = makeSupabase(baseStore({ transaction_tax_classifications: reviewRows }));

  const summary = await getTaxReviewQueueSummary({ supabase, businessId: BUSINESS_ID, taxYear: 2026 });

  assert.equal(summary.needsReviewCount, 423);
  assert.equal(summary.byReason.missing_qbo_account, 212);
  assert.equal(summary.byReason.low_confidence, 423);
});

test("stale expectedUpdatedAt returns conflict and business isolation is enforced", async () => {
  const supabase = makeSupabase(baseStore());
  await assert.rejects(
    () => applyClassificationOverride({
      supabase,
      businessId: BUSINESS_ID,
      taxYear: 2026,
      transactionId: "txn-1",
      input: { taxCategory: "meals", deductibilityStatus: "partially_deductible", deductiblePercent: 50, reason: "Late update.", expectedUpdatedAt: "stale" },
      actor: actor(),
    }),
    (err) => err.code === "classification_conflict"
  );
  await assert.rejects(
    () => applyClassificationOverride({
      supabase,
      businessId: "99999999-9999-4999-8999-999999999999",
      taxYear: 2026,
      transactionId: "txn-1",
      input: { taxCategory: "meals", deductibilityStatus: "partially_deductible", deductiblePercent: 50, reason: "Wrong business." },
      actor: actor(),
    }),
    (err) => err.code === "classification_not_found"
  );
});

test("atomic RPC rollback keeps history and classification in sync on failures", async () => {
  const historyFailure = makeSupabase(baseStore({ failOverrideHistoryInsert: true }));
  await assert.rejects(
    () => applyClassificationOverride({
      supabase: historyFailure,
      businessId: BUSINESS_ID,
      taxYear: 2026,
      transactionId: "txn-1",
      input: { taxCategory: "meals", deductibilityStatus: "partially_deductible", deductiblePercent: 50, reason: "Should roll back." },
      actor: actor(),
    }),
    (err) => err.code === "classification_override_failed"
  );
  assert.equal(historyFailure.store.tax_classification_overrides.length, 0);
  assert.equal(historyFailure.store.transaction_tax_classifications[0].tax_category, "unclassified");

  const updateFailure = makeSupabase(baseStore({ failOverrideUpdate: true }));
  await assert.rejects(
    () => applyClassificationOverride({
      supabase: updateFailure,
      businessId: BUSINESS_ID,
      taxYear: 2026,
      transactionId: "txn-1",
      input: { taxCategory: "meals", deductibilityStatus: "partially_deductible", deductiblePercent: 50, reason: "Should roll back." },
      actor: actor(),
    }),
    (err) => err.code === "classification_override_failed"
  );
  assert.equal(updateFailure.store.tax_classification_overrides.length, 0);
  assert.equal(updateFailure.store.transaction_tax_classifications[0].tax_category, "unclassified");
});

test("concurrent stale override is rejected without a second history row", async () => {
  const supabase = makeSupabase(baseStore());
  await applyClassificationOverride({
    supabase,
    businessId: BUSINESS_ID,
    taxYear: 2026,
    transactionId: "txn-1",
    input: { taxCategory: "meals", deductibilityStatus: "partially_deductible", deductiblePercent: 50, reason: "First writer.", expectedUpdatedAt: "old" },
    actor: actor(),
  });
  await assert.rejects(
    () => applyClassificationOverride({
      supabase,
      businessId: BUSINESS_ID,
      taxYear: 2026,
      transactionId: "txn-1",
      input: { taxCategory: "office_expense", deductibilityStatus: "fully_deductible", reason: "Second stale writer.", expectedUpdatedAt: "old" },
      actor: actor(),
    }),
    (err) => err.code === "classification_conflict"
  );
  assert.equal(supabase.store.tax_classification_overrides.length, 1);
  assert.equal(supabase.store.transaction_tax_classifications[0].tax_category, "meals");
});

test("bulk override uses one atomic RPC for selected rows", async () => {
  const supabase = makeSupabase(baseStore({
    bank_transactions: [bankTxn({ id: "txn-1" }), bankTxn({ id: "txn-2" })],
    transaction_categorizations: [cat({ transaction_id: "txn-1" }), cat({ transaction_id: "txn-2" })],
    transaction_tax_classifications: [
      classification({ id: "class-1", transaction_id: "txn-1", book_amount: -100 }),
      classification({ id: "class-2", transaction_id: "txn-2", book_amount: -246 }),
      classification({ id: "class-3", transaction_id: "txn-3", book_amount: -50 }),
    ],
    tax_review_tasks: [
      { id: "task-1", business_id: BUSINESS_ID, dedupe_key: "tax_classification:2026:txn-1", status: "open" },
      { id: "task-2", business_id: BUSINESS_ID, dedupe_key: "tax_classification:2026:txn-2", status: "open" },
    ],
  }));
  const result = await bulkApplyClassificationOverrides({
    supabase,
    businessId: BUSINESS_ID,
    taxYear: 2026,
    transactionIds: ["txn-1", "txn-2"],
    input: { taxCategory: "meals", deductibilityStatus: "partially_deductible", deductiblePercent: 50, reason: "Bulk meal confirmation." },
    actor: actor(),
  });
  assert.equal(supabase.store.rpcCalls.apply_tax_classification_override_batch, 1);
  assert.equal(supabase.store.rpcCalls.apply_tax_classification_override || 0, 0);
  assert.equal(supabase.store.queryCalls.tax_review_tasks_update, 1);
  assert.equal(result.updated, 2);
  assert.equal(result.failed, 0);
  assert.equal(supabase.store.tax_classification_overrides.length, 2);
  assert.equal(supabase.store.transaction_tax_classifications.find((row) => row.transaction_id === "txn-3").tax_category, "unclassified");
});

test("bulk override operation count does not scale frontend work by selection size", async () => {
  for (const count of [1, 3, 9, 25]) {
    const transactionIds = Array.from({ length: count }, (_, index) => `txn-${index + 1}`);
    const supabase = makeSupabase(baseStore({
      bank_transactions: transactionIds.map((id) => bankTxn({ id })),
      transaction_categorizations: transactionIds.map((id) => cat({ transaction_id: id })),
      transaction_tax_classifications: transactionIds.map((id, index) => classification({ id: `class-${index + 1}`, transaction_id: id, book_amount: -20 })),
      tax_review_tasks: transactionIds.map((id, index) => ({ id: `task-${index + 1}`, business_id: BUSINESS_ID, dedupe_key: `tax_classification:2026:${id}`, status: "open" })),
    }));
    const started = performance.now();
    const result = await bulkApplyClassificationOverrides({
      supabase,
      businessId: BUSINESS_ID,
      taxYear: 2026,
      transactionIds,
      input: { taxCategory: "meals", deductibilityStatus: "partially_deductible", deductiblePercent: 50, reason: "Bulk meal confirmation." },
      actor: actor(),
    });
    const elapsedMs = performance.now() - started;
    assert.equal(result.updated, count);
    assert.equal(supabase.store.rpcCalls.apply_tax_classification_override_batch, 1);
    assert.equal(supabase.store.rpcCalls.apply_tax_classification_override || 0, 0);
    assert.equal(supabase.store.queryCalls.tax_review_tasks_update, 1);
    assert.ok(elapsedMs < 50, `local mocked batch should not scale materially, got ${elapsedMs}ms for ${count}`);
  }
});

test("bulk override rejects missing selected rows atomically", async () => {
  const supabase = makeSupabase(baseStore());
  await assert.rejects(
    () => bulkApplyClassificationOverrides({
      supabase,
      businessId: BUSINESS_ID,
      taxYear: 2026,
      transactionIds: ["txn-1", "missing"],
      input: { taxCategory: "office_expense", deductibilityStatus: "fully_deductible", reason: "Bulk update." },
      actor: actor(),
    }),
    (err) => err.code === "classification_not_found"
  );
  assert.equal(supabase.store.tax_classification_overrides.length, 0);
  assert.equal(supabase.store.transaction_tax_classifications[0].tax_category, "unclassified");
});

test("user-confirmed decisions can be edited through the bounded batch path", async () => {
  const supabase = makeSupabase(baseStore({
    transaction_tax_classifications: [
      classification({
        classification_status: "user_confirmed",
        user_override: true,
        tax_category: "meals",
        deductibility_status: "partially_deductible",
        deductible_percent: 50,
        deductible_amount: 50,
        nondeductible_amount: 50,
        requires_review: false,
      }),
    ],
  }));
  const result = await bulkApplyClassificationOverrides({
    supabase,
    businessId: BUSINESS_ID,
    taxYear: 2026,
    transactionIds: ["txn-1"],
    input: {
      taxCategory: "meals",
      deductibilityStatus: "nondeductible",
      deductiblePercent: 0,
      reason: "Changed meal to personal.",
      allowUserConfirmedEdit: true,
      protectConfirmedAuthority: true,
    },
    actor: actor(),
  });

  assert.equal(result.updated, 1);
  assert.equal(supabase.store.rpcCalls.apply_tax_classification_override_batch, 1);
  assert.equal(supabase.store.transaction_tax_classifications[0].classification_status, "user_confirmed");
  assert.equal(supabase.store.transaction_tax_classifications[0].user_override, true);
  assert.equal(supabase.store.transaction_tax_classifications[0].deductible_amount, 0);
  assert.equal(supabase.store.tax_classification_overrides.length, 1);
});

test("user-confirmed decisions can be explicitly returned to needs review", async () => {
  const supabase = makeSupabase(baseStore({
    transaction_tax_classifications: [
      classification({
        classification_status: "user_confirmed",
        user_override: true,
        tax_category: "utilities",
        deductibility_status: "fully_deductible",
        deductible_percent: 100,
        deductible_amount: 100,
        requires_review: false,
      }),
    ],
  }));
  const result = await bulkApplyClassificationOverrides({
    supabase,
    businessId: BUSINESS_ID,
    taxYear: 2026,
    transactionIds: ["txn-1"],
    input: {
      taxCategory: "utilities",
      deductibilityStatus: "needs_review",
      deductiblePercent: 0,
      classificationStatus: "needs_review",
      clearUserOverride: true,
      reason: "Return to review.",
      allowUserConfirmedEdit: true,
      protectConfirmedAuthority: true,
    },
    actor: actor(),
  });

  assert.equal(result.updated, 1);
  assert.equal(supabase.store.transaction_tax_classifications[0].classification_status, "needs_review");
  assert.equal(supabase.store.transaction_tax_classifications[0].requires_review, true);
  assert.equal(supabase.store.transaction_tax_classifications[0].user_override, false);
  assert.equal(supabase.store.tax_classification_overrides.length, 1);
  assert.equal(supabase.store.tax_classification_overrides[0].previous_values.classification_status, "user_confirmed");
  assert.equal(supabase.store.tax_classification_overrides[0].new_values.classification_status, "needs_review");
});

test("ordinary user batch edits still protect CPA authority", async () => {
  const supabase = makeSupabase(baseStore({
    transaction_tax_classifications: [
      classification({
        classification_status: "cpa_confirmed",
        cpa_override: true,
        tax_category: "meals",
        deductibility_status: "partially_deductible",
        deductible_percent: 50,
      }),
    ],
  }));
  await assert.rejects(
    () => bulkApplyClassificationOverrides({
      supabase,
      businessId: BUSINESS_ID,
      taxYear: 2026,
      transactionIds: ["txn-1"],
      input: {
        taxCategory: "meals",
        deductibilityStatus: "nondeductible",
        deductiblePercent: 0,
        reason: "User attempted CPA edit.",
        allowUserConfirmedEdit: true,
        protectConfirmedAuthority: true,
      },
      actor: actor(),
    }),
    (err) => err.code === "confirmed_authority_protected"
  );
  assert.equal(supabase.store.tax_classification_overrides.length, 0);
  assert.equal(supabase.store.transaction_tax_classifications[0].classification_status, "cpa_confirmed");
});

test("tax review holding uses selected-row batch override with null deduction fields and preserves QuickBooks GL", async () => {
  const supabase = makeSupabase(baseStore({
    bank_transactions: [bankTxn({ id: "txn-1" }), bankTxn({ id: "txn-2" })],
    transaction_categorizations: [
      cat({ transaction_id: "txn-1", final_qbo_account_name: "Supplies" }),
      cat({ transaction_id: "txn-2", final_qbo_account_name: "Supplies" }),
    ],
    transaction_tax_classifications: [
      classification({
        id: "class-1",
        transaction_id: "txn-1",
        tax_category: "supplies_materials",
        classification_status: "needs_review",
        deductibility_status: "fully_deductible",
        deductible_percent: 100,
        deductible_amount: 100,
        source_qbo_account_name: "Supplies",
        metadata: { direction: "OUTFLOW", source_qbo_account_name: "Supplies" },
      }),
      classification({
        id: "class-2",
        transaction_id: "txn-2",
        tax_category: "supplies_materials",
        classification_status: "needs_review",
        deductibility_status: "fully_deductible",
        deductible_percent: 100,
        deductible_amount: 50,
        book_amount: -50,
        source_qbo_account_name: "Supplies",
        metadata: { direction: "OUTFLOW", source_qbo_account_name: "Supplies" },
      }),
    ],
  }));

  const result = await moveClassificationsToTaxReview({
    supabase,
    businessId: BUSINESS_ID,
    taxYear: 2026,
    transactionIds: ["txn-1"],
    reasonCode: "possible_equipment_purchase",
    reasonNote: "Possible equipment purchase",
    bookkeepingIssue: true,
    actor: actor(),
  });

  assert.equal(result.updated, 1);
  assert.equal(supabase.store.rpcCalls.apply_tax_classification_override_batch, 1);
  const held = supabase.store.transaction_tax_classifications.find((row) => row.transaction_id === "txn-1");
  const untouched = supabase.store.transaction_tax_classifications.find((row) => row.transaction_id === "txn-2");
  assert.equal(held.classification_status, "needs_tax_review");
  assert.equal(held.tax_category, "tax_review_holding");
  assert.equal(held.deductibility_status, "not_yet_determined");
  assert.equal(held.deductible_percent, null);
  assert.equal(held.deductible_amount, null);
  assert.equal(held.requires_review, true);
  assert.equal(held.metadata.is_holding, true);
  assert.equal(held.metadata.bookkeeping_review_flag, true);
  assert.equal(held.source_qbo_account_name, "Supplies");
  assert.equal(untouched.tax_category, "supplies_materials");
  assert.equal(supabase.store.tax_classification_overrides.length, 1);
  assert.equal(supabase.store.tax_classification_overrides[0].previous_values.tax_category, "supplies_materials");
  assert.equal(supabase.store.tax_classification_overrides[0].new_values.classification_status, "needs_tax_review");
});

test("tax review holding cannot silently overwrite CPA authority", async () => {
  const supabase = makeSupabase(baseStore({
    transaction_tax_classifications: [
      classification({
        classification_status: "cpa_confirmed",
        cpa_override: true,
        tax_category: "supplies_materials",
        deductibility_status: "fully_deductible",
        deductible_percent: 100,
      }),
    ],
  }));
  await assert.rejects(
    () => moveClassificationsToTaxReview({
      supabase,
      businessId: BUSINESS_ID,
      taxYear: 2026,
      transactionIds: ["txn-1"],
      reasonNote: "Possible equipment purchase",
      actor: actor(),
    }),
    (err) => err.code === "confirmed_authority_protected"
  );
  assert.equal(supabase.store.tax_classification_overrides.length, 0);
});

test("tax review holding migration only updates the selected-row override RPC contract", () => {
  const sql = readFileSync(TAX_REVIEW_HOLDING_MIGRATION, "utf8");
  const preflightSql = readFileSync(TAX_REVIEW_HOLDING_PREFLIGHT, "utf8");
  const postcheckSql = readFileSync(TAX_REVIEW_HOLDING_POSTCHECK, "utf8");
  assert.match(sql, /needs_tax_review/);
  assert.match(sql, /not_yet_determined/);
  assert.match(sql, /tax_review_holding/);
  assert.match(sql, /create or replace function public\.apply_tax_classification_override_batch/);
  assert.doesNotMatch(sql, /update\s+public\.transaction_tax_classifications[\s\S]*where\s+classification_status\s*<>/i);
  assert.doesNotMatch(sql, /insert\s+into\s+public\.transaction_tax_classifications/i);
  assert.doesNotMatch(sql, /tax_classification_runs|tax_recalculation_requests|qbo_|plaid_/i);
  assert.match(preflightSql, /existing_tax_review_holding_rows/);
  assert.match(postcheckSql, /preserves_null_deductible_amount/);
  assert.match(postcheckSql, /invalid_tax_review_holding_rows/);
  for (const script of [preflightSql, postcheckSql]) {
    assert.doesNotMatch(script, /\b(insert|update|delete|alter|drop|create|grant|revoke|truncate)\b/i);
  }
});

function actor(overrides = {}) {
  return { userId: "user-1", role: "user", source: "user", ...overrides };
}

function baseStore(overrides = {}) {
  return {
    bank_transactions: [bankTxn()],
    transaction_categorizations: [cat()],
    qbo_posted_transactions: [],
    transaction_tax_classifications: [classification()],
    tax_classification_overrides: [],
    tax_review_tasks: [],
    tax_deduction_rules: [],
    tax_profiles: [],
    tax_profile_memory: [],
    rpcCalls: {},
    queryCalls: {},
    ...overrides,
  };
}

function bankTxn(overrides = {}) {
  return {
    id: "txn-1",
    business_id: BUSINESS_ID,
    pending: false,
    date: "2026-03-15",
    name: "Vendor charge",
    merchant_name: "Vendor",
    merchant_entity_id: null,
    amount: 100,
    signed_amount: -100,
    direction: "OUTFLOW",
    counterparty_name: "Vendor LLC",
    is_archived: false,
    created_at: "2026-03-15T00:00:00Z",
    ...overrides,
  };
}

function cat(overrides = {}) {
  return {
    business_id: BUSINESS_ID,
    transaction_id: "txn-1",
    status: "posted",
    final_qbo_account_id: "acct-1",
    final_qbo_account_name: "Fees",
    meta: {},
    qbo_txn_id: "qbo-1",
    qbo_txn_type: "Expense",
    posted_at: "2026-03-16T00:00:00Z",
    ...overrides,
  };
}

function classification(overrides = {}) {
  return {
    id: "class-1",
    business_id: BUSINESS_ID,
    transaction_id: "txn-1",
    tax_year: 2026,
    transaction_date: "2026-03-15",
    tax_category: "unclassified",
    deductibility_status: "needs_review",
    deductible_percent: 0,
    book_amount: -100,
    deductible_amount: 0,
    nondeductible_amount: 0,
    capitalizable_amount: 0,
    tax_treatment: { type: "unclassified" },
    classification_status: "needs_review",
    confidence_score: 20,
    confidence_level: "low",
    reason: "No rule",
    requires_review: true,
    metadata: { direction: "OUTFLOW" },
    updated_at: "old",
    created_at: "created",
    ...overrides,
  };
}

function rule(overrides = {}) {
  return {
    id: "rule-1",
    business_id: null,
    scope: "global",
    rule_code: "fees",
    tax_year: 2026,
    jurisdiction: "federal",
    bookkeeping_category: "Fees",
    tax_category: "bank_fees",
    deductibility_status: "fully_deductible",
    default_deductible_percent: 100,
    treatment: { type: "ordinary_expense" },
    requires_review: false,
    priority: 100,
    match_conditions: {},
    is_active: true,
    version: "1",
    ...overrides,
  };
}

function makeSupabase(store) {
  return {
    store,
    from(table) {
      if (table === "tax_transaction_bank_context") table = "bank_transactions";
      return new Query(table, store);
    },
    rpc(name, params) {
      store.rpcCalls[name] = (store.rpcCalls[name] || 0) + 1;
      if (name === "apply_tax_classification_override_batch") {
        return Promise.resolve(applyOverrideBatchRpc(store, params));
      }
      if (name !== "apply_tax_classification_override") {
        return Promise.resolve({ data: null, error: { code: "rpc_not_found", message: "Unknown RPC" } });
      }
      return Promise.resolve(applyOverrideRpc(store, params));
    },
  };
}

function applyOverrideBatchRpc(store, params) {
  const snapshotRows = store.transaction_tax_classifications.map((row) => ({ ...row, metadata: { ...(row.metadata || {}) } }));
  const snapshotHistory = [...store.tax_classification_overrides];
  const updated = [];
  for (const item of params.p_items || []) {
    const result = applyOverrideRpc(store, {
      p_business_id: params.p_business_id,
      p_tax_year: params.p_tax_year,
      p_transaction_id: item.transaction_id,
      p_actor_user_id: params.p_actor_user_id,
      p_override_source: params.p_override_source,
      p_override_reason: params.p_override_reason,
      p_tax_category: item.tax_category,
      p_deductibility_status: item.deductibility_status,
      p_deductible_percent: item.deductible_percent,
      p_tax_treatment: item.tax_treatment,
      p_classification_status: item.classification_status,
      p_expected_updated_at: item.expected_updated_at,
      p_metadata: item.metadata,
      p_book_amount: item.book_amount,
      p_deductible_amount: item.deductible_amount,
      p_nondeductible_amount: item.nondeductible_amount,
      p_capitalizable_amount: item.capitalizable_amount,
      p_confidence_score: item.confidence_score,
      p_confidence_level: item.confidence_level,
      p_source: item.source,
      p_requires_review: item.requires_review,
      p_reason: item.reason,
      p_user_override: item.user_override,
      p_cpa_override: item.cpa_override,
    });
    if (result.error) {
      store.transaction_tax_classifications = snapshotRows;
      store.tax_classification_overrides = snapshotHistory;
      return result;
    }
    updated.push(result.data);
  }
  return { data: updated, error: null };
}

function applyOverrideRpc(store, params) {
  const rows = store.transaction_tax_classifications;
  const idx = rows.findIndex((row) =>
    row.business_id === params.p_business_id &&
    row.transaction_id === params.p_transaction_id &&
    row.tax_year === params.p_tax_year
  );
  if (idx < 0) return { data: null, error: { code: "P0002", message: "classification_not_found" } };
  const current = rows[idx];
  if (params.p_expected_updated_at && current.updated_at && String(params.p_expected_updated_at) !== String(current.updated_at)) {
    return { data: null, error: { code: "40001", message: "classification_conflict" } };
  }
  if (params.p_classification_status === "cpa_confirmed" && !["cpa", "admin"].includes(params.p_override_source)) {
    return { data: null, error: { code: "22023", message: "invalid_tax_classification_override" } };
  }
  if (Number(params.p_deductible_percent) < 0 || Number(params.p_deductible_percent) > 100) {
    return { data: null, error: { code: "22023", message: "invalid_tax_classification_override" } };
  }
  if (store.failOverrideHistoryInsert) {
    return { data: null, error: { code: "23514", message: "history insert failed" } };
  }
  if (store.failOverrideUpdate) {
    return { data: null, error: { code: "23514", message: "classification update failed" } };
  }

  const previous = snapshot(current);
  const metadata = { ...(current.metadata || {}), ...(params.p_metadata || {}) };
  const updated = {
    ...current,
    tax_category: params.p_tax_category,
    deductibility_status: params.p_deductibility_status,
    deductible_percent: params.p_deductible_percent,
    book_amount: params.p_book_amount,
    deductible_amount: params.p_deductible_amount,
    nondeductible_amount: params.p_nondeductible_amount,
    capitalizable_amount: params.p_capitalizable_amount,
    tax_treatment: params.p_tax_treatment,
    classification_status: params.p_classification_status,
    confidence_score: params.p_confidence_score,
    confidence_level: params.p_confidence_level,
    source: params.p_source,
    requires_review: params.p_requires_review,
    reason: params.p_reason,
    user_override: params.p_user_override === true,
    cpa_override: params.p_cpa_override === true,
    metadata,
    updated_at: new Date().toISOString(),
  };
  const next = snapshot(updated);
  store.tax_classification_overrides.push({
    id: `override-${store.tax_classification_overrides.length + 1}`,
    business_id: params.p_business_id,
    tax_year: params.p_tax_year,
    transaction_id: params.p_transaction_id,
    classification_id: current.id,
    previous_values: previous,
    new_values: next,
    override_source: params.p_override_source,
    override_reason: params.p_override_reason,
    overridden_by: params.p_actor_user_id,
    created_at: new Date().toISOString(),
  });
  rows[idx] = updated;
  return { data: updated, error: null };
}

function snapshot(row) {
  return {
    tax_category: row.tax_category,
    deductibility_status: row.deductibility_status,
    deductible_percent: row.deductible_percent,
    deductible_amount: row.deductible_amount,
    nondeductible_amount: row.nondeductible_amount,
    capitalizable_amount: row.capitalizable_amount,
    classification_status: row.classification_status,
    reason: row.reason,
    requires_review: row.requires_review,
  };
}

class Query {
  constructor(table, store) {
    this.table = table;
    this.store = store;
    this.rows = [...(store[table] || [])];
    this.patch = null;
  }
  select() { return this; }
  eq(field, value) {
    this.rows = this.rows.filter((row) => row[field] === value);
    return this;
  }
  in(field, values) {
    const set = new Set(values.map(String));
    this.rows = this.rows.filter((row) => set.has(String(row[field])));
    return this;
  }
  gte(field, value) {
    this.rows = this.rows.filter((row) => String(row[field] || "") >= String(value));
    return this;
  }
  lte(field, value) {
    this.rows = this.rows.filter((row) => String(row[field] || "") <= String(value));
    return this;
  }
  is(field, value) {
    this.rows = this.rows.filter((row) => row[field] === value);
    return this;
  }
  order() { return this; }
  limit(n) {
    this.rows = this.rows.slice(0, n);
    return this;
  }
  range(start, end) {
    this.rows = this.rows.slice(start, end + 1);
    return this;
  }
  insert(row) {
    const stored = { id: `${this.table}-${this.store[this.table].length + 1}`, ...row };
    this.store[this.table].push(stored);
    this.rows = [stored];
    return this;
  }
  upsert(row) {
    const rows = this.store[this.table];
    const idx = rows.findIndex((existing) =>
      (row.dedupe_key && existing.business_id === row.business_id && existing.dedupe_key === row.dedupe_key) ||
      (row.transaction_id && existing.business_id === row.business_id && existing.transaction_id === row.transaction_id && existing.tax_year === row.tax_year)
    );
    if (idx >= 0) rows[idx] = { ...rows[idx], ...row };
    else rows.push({ id: `${this.table}-${rows.length + 1}`, ...row });
    this.rows = [idx >= 0 ? rows[idx] : rows[rows.length - 1]];
    return this;
  }
  update(patch) {
    this.patch = patch;
    this.store.queryCalls[`${this.table}_update`] = (this.store.queryCalls[`${this.table}_update`] || 0) + 1;
    return this;
  }
  maybeSingle() {
    return Promise.resolve({ data: this.rows[0] || null, error: null });
  }
  single() {
    if (this.patch) {
      const rows = this.store[this.table];
      const target = this.rows[0];
      const idx = rows.findIndex((row) => row === target || row.id === target?.id);
      if (idx >= 0) rows[idx] = { ...rows[idx], ...this.patch };
      this.rows = [idx >= 0 ? rows[idx] : null].filter(Boolean);
    }
    return Promise.resolve({ data: this.rows[0] || null, error: null });
  }
  then(resolve) {
    if (this.patch) {
      const rows = this.store[this.table];
      const ids = new Set(this.rows.map((row) => row.id));
      this.rows = rows.filter((row) => ids.has(row.id)).map((row) => Object.assign(row, this.patch));
    }
    return Promise.resolve({ data: this.rows, error: null }).then(resolve);
  }
}
