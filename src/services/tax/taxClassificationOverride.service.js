import { assertFinalTaxCategory } from "./taxCategoryResolution.js";
import { transactionCategoryChanges } from './taxTransactionCategoryDecision.js';
import { createHash, randomUUID } from "node:crypto";
import { canConfirmSimpleTaxTreatment } from "./taxSimpleTreatmentConfirmation.js";
import { hasAdminBookkeepingWriteCapability } from "../adminBookkeepingAccess.js";
import { isVehicleExpenseRow, VEHICLE_WORKFLOW_AUTHORITY } from "./taxVehicleAuthority.js";
// /src/services/tax/taxClassificationOverride.service.js
import {
  DEDUCTIBILITY_STATUSES,
  TAX_CLASSIFICATION_SOURCES,
  TAX_CLASSIFICATION_STATUSES,
  TAX_CONFIDENCE_LEVELS,
  TAX_JURISDICTIONS,
  normalizeTaxYear,
} from "./taxDomain.js";
import { TaxEngineError, conflictError, forbiddenBusinessError, notFoundError, validationError } from "./taxErrors.js";
import { getTaxClassification, isConfirmed, listTaxClassifications } from "./taxClassification.repository.js";
import { getPostedTransactionForTax } from "./taxPostedTransaction.repository.js";
import { computeClassificationAmounts, normalizeDeductiblePercent } from "./taxClassificationAmounts.js";
import { normalizeQboGlAccountKey } from "./taxQboGlNormalizer.js";
import { emitTaxDataChanged, TAX_CHANGE_TYPES } from "./taxChangeEvents.js";
import { createOrUpdateReviewTaskForClassification, resolveReviewTaskForClassification, resolveReviewTasksForClassifications } from "./taxClassificationReview.service.js";

const OVERRIDE_VERSION = "tax-classification-override-v1";
const BUSINESS_RULE_VERSION = "business-rule-v1";

function assertAdminConfirmationActor(actor, businessId) {
  if (actor?.tenantMode !== "admin_view" || actor.businessId !== businessId || !actor.userId
    || !["admin", "operator", "cpa"].includes(actor.role) || !hasAdminBookkeepingWriteCapability(actor)) {
    throw forbiddenBusinessError("Confirm Tax Treatment requires Admin Bookkeeping Access.");
  }
}

export async function previewAdminTaxTreatment({ supabase, businessId, taxYear, transactionId, actor } = {}) {
  assertAdminConfirmationActor(actor, businessId);
  const current = await requireClassification({ supabase, businessId, taxYear, transactionId });
  if (!canConfirmSimpleTaxTreatment(current) || !current.updated_at) {
    throw conflictError("tax_treatment_confirmation_not_eligible", "This treatment needs its dedicated review workflow. Reload the transactions.");
  }
  return { transactionId, expectedUpdatedAt: current.updated_at, taxCategory: current.tax_category,
    deductiblePercent: Number(current.deductible_percent), deductibleAmount: Number(current.deductible_amount),
    bookAmount: Math.abs(Number(current.book_amount)), ruleCode: current.rule_code };
}

export async function confirmAdminTaxTreatment({ supabase, businessId, taxYear, transactionId, actor, expectedUpdatedAt, reason } = {}) {
  const preview = await previewAdminTaxTreatment({ supabase, businessId, taxYear, transactionId, actor });
  if (!expectedUpdatedAt || preview.expectedUpdatedAt !== expectedUpdatedAt) {
    throw conflictError("tax_treatment_preview_stale", "This treatment changed. Reload its preview before confirming.");
  }
  if (typeof reason !== "string" || reason.trim().length < 8 || reason.trim().length > 1000) {
    throw validationError("confirmation_reason_required", "Enter an audit reason of 8–1000 characters.");
  }
  const current = await requireClassification({ supabase, businessId, taxYear, transactionId });
  assertNoStaleWrite(current, expectedUpdatedAt);
  if (!canConfirmSimpleTaxTreatment(current)) throw conflictError("tax_treatment_preview_stale", "Reload the current treatment before confirming.");
  const scope = { scope_type: "exact_transactions", decision_mode: "tax_mapping",
    qbo_account_id: String(current.source_qbo_account_id || current.metadata?.source_qbo_account_id), reason: reason.trim() };
  const item = { transaction_id: transactionId, classification_id: current.id, expected_updated_at: expectedUpdatedAt,
    tax_category: current.tax_category, deductibility_status: current.deductibility_status, deductible_percent: 100,
    deductible_amount: current.deductible_amount, nondeductible_amount: current.nondeductible_amount,
    capitalizable_amount: current.capitalizable_amount, tax_treatment: current.tax_treatment,
    classification_status: "bizzi_operator_confirmed", source: "bizzi_operator",
    metadata: { operator_reason: reason.trim(), confirmation_workflow: "admin_current_tax_treatment", selected_rule_code: current.rule_code } };
  const fingerprint = createHash("sha256").update(JSON.stringify({ businessId, taxYear, scope, item })).digest("hex");
  // Reuse the audited operator RPC, which locks and compares the exact row version.
  // The older generic override RPC does not support operator-confirmed authority.
  const { data, error } = await supabase.rpc("apply_bizzi_operator_tax_decision", {
    p_business_id: businessId, p_tax_year: taxYear, p_actor_user_id: actor.userId,
    p_actor_authority: "bizzi_operator", p_request_id: randomUUID(), p_idempotency_key: randomUUID(),
    p_scope: scope, p_scope_fingerprint: fingerprint, p_payload_fingerprint: fingerprint,
    p_expected_population_transaction_ids: [transactionId], p_items: [item], p_rule: {},
  });
  if (error) {
    if (["40001", "PT409"].includes(error.code)) throw conflictError("tax_treatment_preview_stale", "This treatment changed. Reload its preview before confirming.");
    throw mapOverrideRpcError(error, { transactionId, taxYear });
  }
  emitTaxDataChanged({ businessId, taxYear, changeType: TAX_CHANGE_TYPES.CLASSIFICATION_OVERRIDDEN, entityId: transactionId, userId: actor.userId });
  return data;
}
export const TAX_REVIEW_HOLDING_CATEGORY = "tax_review_holding";
export const TAX_REVIEW_HOLDING_ACTION = "moved_to_tax_review";

export async function changeTransactionTaxCategory({ supabase, businessId, taxYear, transactionId, input = {}, actor = {} } = {}) {
  if (!input.expectedUpdatedAt) throw validationError('classification_revision_required', 'Reload this transaction before changing its category.');
  const changes = transactionCategoryChanges(input);
  const current = await requireClassification({ supabase, businessId, taxYear, transactionId });
  if (current.tax_category === 'tax_review_holding' || current.classification_status === 'needs_tax_review') {
    throw conflictError('tax_follow_up_required', 'Resolve the bookkeeping or tax follow-up for this transaction before changing its category.');
  }
  if (['income', 'transfer', 'balance_sheet', 'owner_draw', 'owner_contribution'].includes(current.tax_category)
    || ['balance_sheet', 'excluded'].includes(current.deductibility_status)) {
    throw conflictError('transaction_outside_deductions', 'This transaction is outside expense deductions. Review its bookkeeping classification first.');
  }
  return applyClassificationOverride({ supabase, businessId, taxYear, transactionId, actor, deferChangeEvent: true,
    input: { ...changes, expectedUpdatedAt: input.expectedUpdatedAt, createBusinessRule: false,
      reason: `Changed this transaction's tax category from ${current.tax_category} to ${changes.taxCategory} in All transactions.`,
      metadata: { transaction_category_exception: true },
    },
  });
}

export async function applyClassificationOverride({ supabase, businessId, taxYear, transactionId, input = {}, actor = {}, deferChangeEvent = false } = {}) {
  const year = requireTaxYear(taxYear);
  const current = await requireClassification({ supabase, businessId, taxYear: year, transactionId });
  assertNoStaleWrite(current, input.expectedUpdatedAt);
  if (isVehicleExpenseRow(current)) throw conflictError("vehicle_change_requires_preview", "Use the vehicle Change treatment preview before editing these expenses.");
  assertActorMayOverrideAuthority(current, actor);
  if (input.protectConfirmedAuthority && hasConfirmedAuthority(current)) {
    throw conflictError("confirmed_authority_protected", "Confirmed tax classification authority is protected.", {
      transactionId,
      taxYear: year,
    });
  }
  if (isConfirmed(current) && !input.reason) {
    throw validationError("override_reason_required", "A reason is required to override a confirmed classification.", { field: "reason" });
  }

  const transaction = await getPostedTransactionForTax({ supabase, businessId, transactionId });
  const next = buildUpdatedClassification({ current, input, actor, transaction, status: statusForActor(actor) });
  const updated = await applyOverrideAtomically({ supabase, businessId, taxYear: year, transactionId, current, next, actor, reason: input.reason || "Classification override." });
  let businessRule = null;
  if (input.createBusinessRule) {
    businessRule = await createBusinessOverrideRule({ supabase, businessId, taxYear: year, transaction, classification: updated, input, actor });
    emitTaxDataChanged({ businessId, taxYear: year, changeType: TAX_CHANGE_TYPES.BUSINESS_RULE_CREATED, entityId: businessRule?.id, userId: actor.userId });
  }
  await resolveReviewTaskForClassification({ supabase, businessId, taxYear: year, transactionId, actor });
  if (!deferChangeEvent) emitTaxDataChanged({ businessId, taxYear: year, changeType: TAX_CHANGE_TYPES.CLASSIFICATION_OVERRIDDEN, entityId: transactionId, userId: actor.userId, metadata: classificationEventMetadata(current, updated, input.reason) });
  return { classification: updated, businessRule };
}

export async function confirmClassification({ supabase, businessId, taxYear, transactionId, actor = {}, confirmationType = "user", reason = null, expectedUpdatedAt = null } = {}) {
  const year = requireTaxYear(taxYear);
  const role = resolveActorRole(actor);
  if (confirmationType === "cpa" && !["cpa", "admin"].includes(role)) {
    throw forbiddenBusinessError("CPA confirmation requires CPA or admin authorization.");
  }
  const current = await requireClassification({ supabase, businessId, taxYear: year, transactionId });
  assertNoStaleWrite(current, expectedUpdatedAt);
  statusForActor(actor);
  if (isVehicleExpenseRow(current)) throw conflictError("vehicle_change_requires_preview", "Use Change treatment to confirm a vehicle method and preview its full effect.");
  assertFinalTaxCategory(current.tax_category);
  const nextStatus = confirmationType === "cpa" ? TAX_CLASSIFICATION_STATUSES.CPA_CONFIRMED : TAX_CLASSIFICATION_STATUSES.USER_CONFIRMED;
  const next = {
    ...current,
    classification_status: nextStatus,
    confidence_score: 100,
    confidence_level: TAX_CONFIDENCE_LEVELS.HIGH,
    requires_review: false,
    source: confirmationType === "cpa" ? TAX_CLASSIFICATION_SOURCES.CPA : TAX_CLASSIFICATION_SOURCES.USER,
    user_override: nextStatus === TAX_CLASSIFICATION_STATUSES.USER_CONFIRMED || current.user_override === true,
    cpa_override: nextStatus === TAX_CLASSIFICATION_STATUSES.CPA_CONFIRMED || current.cpa_override === true,
    metadata: mergeMetadata(current.metadata, { confirmed_at: new Date().toISOString(), confirmed_by: actor.userId || null, confirmation_type: confirmationType }),
  };
  const updated = await applyOverrideAtomically({ supabase, businessId, taxYear: year, transactionId, current, next, actor, reason: reason || `${confirmationType} confirmation.` });
  await resolveReviewTaskForClassification({ supabase, businessId, taxYear: year, transactionId, actor });
  emitTaxDataChanged({ businessId, taxYear: year, changeType: TAX_CHANGE_TYPES.CLASSIFICATION_CONFIRMED, entityId: transactionId, userId: actor.userId, metadata: classificationEventMetadata(current, updated, reason) });
  return updated;
}

export async function rejectSuggestedClassification({ supabase, businessId, taxYear, transactionId, reason, actor = {} } = {}) {
  if (!reason) throw validationError("rejection_reason_required", "A reason is required to reject a classification.", { field: "reason" });
  const year = requireTaxYear(taxYear);
  const current = await requireClassification({ supabase, businessId, taxYear: year, transactionId });
  const next = {
    ...current,
    classification_status: TAX_CLASSIFICATION_STATUSES.NEEDS_REVIEW,
    requires_review: true,
    reason,
    metadata: mergeMetadata(current.metadata, { user_rejected_suggestion: true, rejection_reason: reason }),
  };
  const updated = await applyOverrideAtomically({ supabase, businessId, taxYear: year, transactionId, current, next, actor, reason });
  await createOrUpdateReviewTaskForClassification({ supabase, businessId, taxYear: year, classification: updated, reasonCode: "user_rejected_suggestion" });
  emitTaxDataChanged({ businessId, taxYear: year, changeType: TAX_CHANGE_TYPES.CLASSIFICATION_REJECTED, entityId: transactionId, userId: actor.userId, metadata: classificationEventMetadata(current, updated, reason) });
  return updated;
}

export async function excludeTransactionFromTax({ supabase, businessId, taxYear, transactionId, reason, actor = {} } = {}) {
  if (!reason) throw validationError("exclusion_reason_required", "A reason is required to exclude a transaction.", { field: "reason" });
  const year = requireTaxYear(taxYear);
  const current = await requireClassification({ supabase, businessId, taxYear: year, transactionId });
  const amounts = computeClassificationAmounts({ signedAmount: current.book_amount, direction: current.metadata?.direction, deductibilityStatus: "excluded", deductiblePercent: 0, taxCategory: "excluded" });
  const next = {
    ...current,
    tax_category: "excluded",
    deductibility_status: DEDUCTIBILITY_STATUSES.NEEDS_REVIEW,
    deductible_percent: 0,
    deductible_amount: amounts.deductibleAmount,
    nondeductible_amount: amounts.nondeductibleAmount,
    capitalizable_amount: amounts.capitalizableAmount,
    classification_status: TAX_CLASSIFICATION_STATUSES.EXCLUDED,
    requires_review: false,
    reason,
    metadata: mergeMetadata(current.metadata, { excluded_at: new Date().toISOString(), exclusion_reason: reason }),
  };
  const updated = await applyOverrideAtomically({ supabase, businessId, taxYear: year, transactionId, current, next, actor, reason });
  await resolveReviewTaskForClassification({ supabase, businessId, taxYear: year, transactionId, actor });
  emitTaxDataChanged({ businessId, taxYear: year, changeType: TAX_CHANGE_TYPES.CLASSIFICATION_EXCLUDED, entityId: transactionId, userId: actor.userId, metadata: classificationEventMetadata(current, updated, reason) });
  return updated;
}

export async function restoreExcludedTransaction({ supabase, businessId, taxYear, transactionId, actor = {} } = {}) {
  const year = requireTaxYear(taxYear);
  const current = await requireClassification({ supabase, businessId, taxYear: year, transactionId });
  const next = {
    ...current,
    tax_category: "unclassified",
    deductibility_status: DEDUCTIBILITY_STATUSES.NEEDS_REVIEW,
    deductible_percent: 0,
    deductible_amount: 0,
    nondeductible_amount: 0,
    capitalizable_amount: 0,
    classification_status: TAX_CLASSIFICATION_STATUSES.NEEDS_REVIEW,
    requires_review: true,
    reason: "Restored from tax exclusion for review.",
    metadata: mergeMetadata(current.metadata, { restored_at: new Date().toISOString() }),
  };
  const updated = await applyOverrideAtomically({ supabase, businessId, taxYear: year, transactionId, current, next, actor, reason: "Restored excluded classification." });
  await createOrUpdateReviewTaskForClassification({ supabase, businessId, taxYear: year, classification: updated, reasonCode: "no_matching_rule" });
  emitTaxDataChanged({ businessId, taxYear: year, changeType: TAX_CHANGE_TYPES.CLASSIFICATION_RESTORED, entityId: transactionId, userId: actor.userId, metadata: classificationEventMetadata(current, updated, "Restored excluded classification.") });
  return updated;
}

export async function getClassificationHistory({ supabase, businessId, taxYear, transactionId } = {}) {
  const year = requireTaxYear(taxYear);
  const { data, error } = await supabase
    .from("tax_classification_overrides")
    .select("*")
    .eq("business_id", businessId)
    .eq("transaction_id", transactionId)
    .eq("tax_year", year)
    .order("created_at", { ascending: false });
  if (error) throw error;
  return data || [];
}

export async function bulkApplyClassificationOverrides({ supabase, businessId, taxYear, transactionIds = [], input = {}, actor = {} } = {}) {
  const ids = Array.from(new Set(transactionIds)).slice(0, 100);
  const result = { attempted: ids.length, updated: 0, unchanged: 0, failed: 0, errors: [], classifications: [] };
  if (!ids.length) return result;
  const year = requireTaxYear(taxYear);
  const inputForBatch = {
    ...input,
    createBusinessRule: false,
    protectConfirmedAuthority: input.protectConfirmedAuthority === true,
    allowUserConfirmedEdit: input.allowUserConfirmedEdit === true,
  };
  const currentRows = await requireBatchClassifications({ supabase, businessId, taxYear: year, transactionIds: ids });
  const { items, currentByTransactionId } = buildClassificationOverrideBatchItems({
    transactionIds: ids,
    currentRows,
    input: inputForBatch,
    actor,
    taxYear: year,
  });
  const updated = await applyBatchOverrideAtomically({
    supabase,
    businessId,
    taxYear: year,
    items,
    actor,
    reason: inputForBatch.reason || "Classification override.",
  });
  result.updated = updated.length;
  result.classifications = updated;
  for (const row of updated) {
    const before = currentByTransactionId.get(String(row.transaction_id));
    emitTaxDataChanged({ businessId, taxYear: year, changeType: TAX_CHANGE_TYPES.CLASSIFICATION_OVERRIDDEN, entityId: row.transaction_id, userId: actor.userId, metadata: classificationEventMetadata(before, row, inputForBatch.reason) });
  }
  if (inputForBatch.classificationStatus === TAX_CLASSIFICATION_STATUSES.NEEDS_TAX_REVIEW) {
    for (const row of updated) {
      await createOrUpdateReviewTaskForClassification({
        supabase,
        businessId,
        taxYear: year,
        classification: row,
        reasonCode: inputForBatch.reasonCode || "needs_tax_review_holding",
      });
    }
  } else {
    await resolveReviewTasksForClassifications({
      supabase,
      businessId,
      taxYear: year,
      transactionIds: updated.map((row) => row.transaction_id),
      actor,
    });
  }
  return result;
}

// Shared preparation path for the legacy 100-row endpoint and the atomic
// grouped-decision command. The latter must build all override rows before it
// enters its single database transaction; keeping this logic here guarantees
// both paths preserve the same authority, amount, and stale-write rules.
export function buildClassificationOverrideBatchItems({ transactionIds = [], currentRows = [], input = {}, actor = {}, taxYear } = {}) {
  const ids = Array.from(new Set(transactionIds.map(String).filter(Boolean)));
  const currentByTransactionId = new Map((currentRows || []).map((row) => [String(row.transaction_id), row]));
  const missing = ids.filter((id) => !currentByTransactionId.has(id));
  if (missing.length) {
    throw notFoundError("classification_not_found", "One or more tax classifications were not found.", { transactionIds: missing, taxYear });
  }
  const roleStatus = statusForActor(actor);
  const items = ids.map((transactionId) => {
    const current = currentByTransactionId.get(transactionId);
    if (isVehicleExpenseRow(current) && !input[VEHICLE_WORKFLOW_AUTHORITY]) throw conflictError("vehicle_change_requires_preview", "Use the vehicle Change treatment preview before editing these expenses.");
    assertActorMayOverrideAuthority(current, actor);
    const expectedUpdatedAt = input.expectedUpdatedAtByTransactionId?.[transactionId] || input.expectedUpdatedAtByTransactionId?.[String(transactionId)] || input.expectedUpdatedAt || null;
    if (expectedUpdatedAt) assertNoStaleWrite(current, expectedUpdatedAt);
    if (input.protectConfirmedAuthority && hasProtectedConfirmedAuthority(current, input)) {
      throw conflictError("confirmed_authority_protected", "Confirmed tax classification authority is protected.", { transactionId, taxYear });
    }
    if (isConfirmed(current) && !input.reason) {
      throw validationError("override_reason_required", "A reason is required to override a confirmed classification.", { field: "reason" });
    }
    const transaction = transactionFromClassification(current);
    const next = buildUpdatedClassification({ current, input, actor, transaction, status: roleStatus });
    return buildBatchOverrideItem({ transactionId, current, next });
  });
  return { items, currentByTransactionId };
}

export async function moveClassificationsToTaxReview({ supabase, businessId, taxYear, transactionIds = [], reasonCode = null, reasonNote = null, expectedUpdatedAtByTransactionId = {}, bookkeepingIssue = false, actor = {} } = {}) {
  const note = typeof reasonNote === "string" && reasonNote.trim() ? reasonNote.trim() : null;
  const code = typeof reasonCode === "string" && reasonCode.trim() ? reasonCode.trim() : null;
  return bulkApplyClassificationOverrides({
    supabase,
    businessId,
    taxYear,
    transactionIds,
    input: {
      taxCategory: TAX_REVIEW_HOLDING_CATEGORY,
      deductibilityStatus: DEDUCTIBILITY_STATUSES.NOT_YET_DETERMINED,
      deductiblePercent: null,
      taxTreatment: { type: "tax_review_holding", reporting_destination: null, non_reportable: true },
      classificationStatus: TAX_CLASSIFICATION_STATUSES.NEEDS_TAX_REVIEW,
      reason: note || "Needs tax review.",
      reasonCode: code,
      protectConfirmedAuthority: true,
      allowUserConfirmedEdit: true,
      expectedUpdatedAtByTransactionId,
      metadata: {
        action: TAX_REVIEW_HOLDING_ACTION,
        is_holding: true,
        tax_review_holding: true,
        reason_code: code,
        reason_note: note,
        bookkeeping_review_flag: bookkeepingIssue === true,
        previous_treatment_preserved: true,
      },
    },
    actor,
  });
}

function hasConfirmedAuthority(row = {}) {
  const status = String(row.classification_status || "").toLowerCase();
  return status === TAX_CLASSIFICATION_STATUSES.USER_CONFIRMED ||
    status === TAX_CLASSIFICATION_STATUSES.BIZZI_OPERATOR_CONFIRMED ||
    status === TAX_CLASSIFICATION_STATUSES.CPA_CONFIRMED ||
    status === "accountant_reviewed" ||
    row.user_override === true ||
    row.cpa_override === true;
}

function hasProtectedConfirmedAuthority(row = {}, input = {}) {
  const status = String(row.classification_status || "").toLowerCase();
  if (status === TAX_CLASSIFICATION_STATUSES.CPA_CONFIRMED || status === "accountant_reviewed" || row.cpa_override === true) return true;
  if (status === TAX_CLASSIFICATION_STATUSES.BIZZI_OPERATOR_CONFIRMED && input.allowOperatorConfirmedEdit !== true) return true;
  if (input.allowUserConfirmedEdit && (status === TAX_CLASSIFICATION_STATUSES.USER_CONFIRMED || row.user_override === true)) return false;
  return hasConfirmedAuthority(row);
}

function buildUpdatedClassification({ current, input, actor, transaction, status }) {
  const requestedStatus = String(input.classificationStatus || "").toLowerCase();
  const effectiveStatus = [TAX_CLASSIFICATION_STATUSES.NEEDS_REVIEW, TAX_CLASSIFICATION_STATUSES.NEEDS_TAX_REVIEW].includes(requestedStatus)
    ? requestedStatus
    : status;
  if (!["needs_review","needs_tax_review"].includes(effectiveStatus)) assertFinalTaxCategory(input.taxCategory || current.tax_category);
  const deductibilityStatus = input.deductibilityStatus || current.deductibility_status;
  const deductiblePercent = input.deductiblePercent == null
    ? normalizeDeductiblePercent({ deductibilityStatus, deductiblePercent: current.deductible_percent })
    : input.deductiblePercent;
  const amounts = computeClassificationAmounts({
    signedAmount: current.book_amount ?? transaction.signedAmount,
    direction: transaction.direction || current.metadata?.direction,
    historicalQboExpense: transaction.sourceTruth?.historicalQboPost === true,
    deductibilityStatus,
    deductiblePercent,
    taxCategory: input.taxCategory || current.tax_category,
  });
  return {
    ...current,
    tax_category: input.taxCategory || current.tax_category,
    deductibility_status: deductibilityStatus,
    deductible_percent: amounts.deductiblePercent,
    book_amount: amounts.bookAmount,
    deductible_amount: amounts.deductibleAmount,
    nondeductible_amount: amounts.nondeductibleAmount,
    capitalizable_amount: amounts.capitalizableAmount,
    tax_treatment: input.taxTreatment || current.tax_treatment,
    classification_status: effectiveStatus,
    confidence_score: [TAX_CLASSIFICATION_STATUSES.NEEDS_REVIEW, TAX_CLASSIFICATION_STATUSES.NEEDS_TAX_REVIEW].includes(effectiveStatus) ? Math.min(Number(current.confidence_score || 0), 60) : 100,
    confidence_level: [TAX_CLASSIFICATION_STATUSES.NEEDS_REVIEW, TAX_CLASSIFICATION_STATUSES.NEEDS_TAX_REVIEW].includes(effectiveStatus) ? TAX_CONFIDENCE_LEVELS.MEDIUM : TAX_CONFIDENCE_LEVELS.HIGH,
    source: actor.source || (["admin", "operator"].includes(resolveActorRole(actor)) ? TAX_CLASSIFICATION_SOURCES.BIZZI_OPERATOR : TAX_CLASSIFICATION_SOURCES.USER),
    requires_review: [TAX_CLASSIFICATION_STATUSES.NEEDS_REVIEW, TAX_CLASSIFICATION_STATUSES.NEEDS_TAX_REVIEW].includes(effectiveStatus),
    reason: input.reason || current.reason,
    user_override: input.clearUserOverride === true ? false : (effectiveStatus === TAX_CLASSIFICATION_STATUSES.USER_CONFIRMED || current.user_override === true),
    cpa_override: effectiveStatus === TAX_CLASSIFICATION_STATUSES.CPA_CONFIRMED || current.cpa_override === true,
    metadata: mergeMetadata(current.metadata, { ...(input.metadata || {}), override_version: OVERRIDE_VERSION, override_actor: actor.userId || null, override_reason: input.reason || null }),
  };
}

async function applyOverrideAtomically({ supabase, businessId, taxYear, transactionId, current, next, actor, reason }) {
  statusForActor(actor);
  assertActorMayOverrideAuthority(current, actor);
  if (isVehicleExpenseRow(current)) throw conflictError("vehicle_change_requires_preview", "Use the vehicle Change treatment preview before editing these expenses.");
  const { data, error } = await supabase.rpc("apply_tax_classification_override", {
    p_business_id: businessId,
    p_tax_year: taxYear,
    p_transaction_id: transactionId,
    p_actor_user_id: actor.userId || null,
    p_override_source: actor.source || actor.role || TAX_CLASSIFICATION_SOURCES.USER,
    p_override_reason: reason || null,
    p_tax_category: next.tax_category,
    p_deductibility_status: next.deductibility_status,
    p_deductible_percent: next.deductible_percent,
    p_tax_treatment: next.tax_treatment || null,
    p_classification_status: next.classification_status,
    p_expected_updated_at: current.updated_at || null,
    p_metadata: next.metadata || {},
    p_book_amount: next.book_amount,
    p_deductible_amount: next.deductible_amount,
    p_nondeductible_amount: next.nondeductible_amount,
    p_capitalizable_amount: next.capitalizable_amount,
    p_confidence_score: next.confidence_score,
    p_confidence_level: next.confidence_level,
    p_source: next.source,
    p_requires_review: next.requires_review,
    p_reason: next.reason,
    p_user_override: next.user_override,
    p_cpa_override: next.cpa_override,
  });
  if (error) throw mapOverrideRpcError(error, { transactionId, taxYear });
  return data || next;
}

async function applyBatchOverrideAtomically({ supabase, businessId, taxYear, items, actor, reason }) {
  const { data, error } = await supabase.rpc("apply_tax_classification_override_batch", {
    p_business_id: businessId,
    p_tax_year: taxYear,
    p_actor_user_id: actor.userId || null,
    p_override_source: actor.source || actor.role || TAX_CLASSIFICATION_SOURCES.USER,
    p_override_reason: reason || null,
    p_items: items,
  });
  if (error) throw mapOverrideRpcError(error, { taxYear, transactionCount: items.length });
  return Array.isArray(data) ? data : [];
}

function buildBatchOverrideItem({ transactionId, current, next }) {
  return {
    classification_id: current.id,
    transaction_id: transactionId,
    expected_updated_at: current.updated_at || null,
    tax_category: next.tax_category,
    deductibility_status: next.deductibility_status,
    deductible_percent: next.deductible_percent,
    tax_treatment: next.tax_treatment || null,
    classification_status: next.classification_status,
    metadata: next.metadata || {},
    book_amount: next.book_amount,
    deductible_amount: next.deductible_amount,
    nondeductible_amount: next.nondeductible_amount,
    capitalizable_amount: next.capitalizable_amount,
    confidence_score: next.confidence_score,
    confidence_level: next.confidence_level,
    source: next.source,
    requires_review: next.requires_review,
    reason: next.reason,
    user_override: next.user_override,
    cpa_override: next.cpa_override,
  };
}

function transactionFromClassification(current = {}) {
  return {
    signedAmount: current.book_amount,
    direction: current.metadata?.direction,
    qboAccountName: current.source_qbo_account_name || current.metadata?.source_qbo_account_name,
    bookkeepingCategory: current.source_qbo_account_name || current.metadata?.source_qbo_account_name,
  };
}

async function requireBatchClassifications({ supabase, businessId, taxYear, transactionIds }) {
  const { rows } = await listTaxClassifications({ supabase, businessId, taxYear, limit: 10000 });
  const wanted = new Set(transactionIds.map(String));
  return rows.filter((row) => wanted.has(String(row.transaction_id)));
}

async function createBusinessOverrideRule({ supabase, businessId, taxYear, transaction, classification, input, actor }) {
  const options = input.businessRuleOptions;
  if (!options) throw validationError("missing_business_rule_options", "businessRuleOptions are required to create a business rule.");
  const row = buildBusinessRule({ businessId, taxYear, transaction, classification, options, actor });
  const { data, error } = await supabase.from("tax_deduction_rules").insert(row).select("*").single();
  if (error) throw error;
  return data || row;
}

function buildBusinessRule({ businessId, taxYear, transaction, classification, options, actor }) {
  const base = {
    business_id: businessId,
    scope: "business_override",
    rule_code: options.ruleCode || `business_${classification.tax_category}_${Date.now()}`,
    tax_year: taxYear,
    jurisdiction: TAX_JURISDICTIONS.FEDERAL,
    entity_type: null,
    tax_category: classification.tax_category,
    deductibility_status: classification.deductibility_status,
    default_deductible_percent: Number(classification.deductible_percent || 0),
    treatment: classification.tax_treatment || { type: "ordinary_expense" },
    requires_review: false,
    priority: 10,
    explanation: options.explanation || "Business-specific tax rule created from user-confirmed override.",
    source_reference: `user-confirmed override by ${actor.userId || "unknown"}`,
    source_url: null,
    verified_at: actor.role === "cpa" || actor.role === "admin" ? new Date().toISOString() : null,
    effective_from: `${taxYear}-01-01`,
    effective_to: null,
    is_active: true,
    version: BUSINESS_RULE_VERSION,
    match_conditions: {},
  };
  if (options.matchType === "qbo_account") {
    if (!transaction.qboAccountId && !transaction.qboAccountName) throw validationError("unsafe_business_rule", "QBO account rule requires a QBO account.");
    const accountName = transaction.qboAccountName || transaction.bookkeepingCategory;
    return {
      ...base,
      qbo_account_type: null,
      qbo_account_subtype: null,
      bookkeeping_category: null,
      match_conditions: { qbo_account_name_keys: [normalizeQboGlAccountKey(accountName)] },
    };
  }
  if (options.matchType === "bookkeeping_category") {
    if (!transaction.bookkeepingCategory) throw validationError("unsafe_business_rule", "Bookkeeping category rule requires a category.");
    return { ...base, bookkeeping_category: transaction.bookkeepingCategory };
  }
  if (options.matchType === "merchant_entity") {
    if (!transaction.merchantEntityId) throw validationError("unsafe_business_rule", "Merchant entity rule requires merchant_entity_id.");
    return { ...base, match_conditions: { merchant_entity_id: transaction.merchantEntityId } };
  }
  if (options.matchType === "merchant_plus_account") {
    if (!transaction.merchantEntityId || !transaction.qboAccountName) throw validationError("unsafe_business_rule", "Merchant plus account rule requires merchant and account context.");
    return { ...base, bookkeeping_category: transaction.qboAccountName, match_conditions: { merchant_entity_id: transaction.merchantEntityId } };
  }
  throw validationError("invalid_business_rule_match_type", "Unsupported business rule match type.");
}

function statusForActor(actor = {}) {
  const role = resolveActorRole(actor);
  if (!actor.userId || (actor.role && !["user", "cpa", "admin", "operator"].includes(actor.role)) || role === "system" || (actor.source && !["user", "cpa", "admin", "operator", "bizzi_operator"].includes(actor.source))) throw new TaxEngineError({ code: "manual_actor_required", message: "Human authorization is required for a manual decision.", status: 403 });
  if (role === "cpa") return TAX_CLASSIFICATION_STATUSES.CPA_CONFIRMED;
  if (role === "admin" || role === "operator") return TAX_CLASSIFICATION_STATUSES.BIZZI_OPERATOR_CONFIRMED;
  return TAX_CLASSIFICATION_STATUSES.USER_CONFIRMED;
}

function resolveActorRole(actor = {}) {
  return ["user", "cpa", "admin", "operator", "system"].includes(actor.role) ? actor.role : "user";
}

function assertActorMayOverrideAuthority(current = {}, actor = {}) {
  const currentStatus = String(current.classification_status || "").toLowerCase();
  const role = resolveActorRole(actor);
  if ((currentStatus === TAX_CLASSIFICATION_STATUSES.CPA_CONFIRMED || currentStatus === "accountant_reviewed" || current.cpa_override === true) && role !== "cpa") {
    throw conflictError("confirmed_authority_protected", "CPA-confirmed Tax treatment cannot be changed by this actor.");
  }
  if (currentStatus === TAX_CLASSIFICATION_STATUSES.BIZZI_OPERATOR_CONFIRMED && role === "user") {
    throw conflictError("confirmed_authority_protected", "Bizzi-operator-confirmed Tax treatment cannot be changed by a customer.");
  }
}

async function requireClassification({ supabase, businessId, taxYear, transactionId }) {
  const row = await getTaxClassification({ supabase, businessId, taxYear, transactionId });
  if (!row) throw notFoundError("classification_not_found", "Tax classification was not found.", { transactionId, taxYear });
  return row;
}

function assertNoStaleWrite(current, expectedUpdatedAt) {
  if (expectedUpdatedAt && current.updated_at && String(expectedUpdatedAt) !== String(current.updated_at)) {
    throw conflictError("classification_conflict", "Classification has changed since it was loaded.", {
      current: {
        transactionId: current.transaction_id,
        taxYear: current.tax_year,
        updatedAt: current.updated_at,
        classificationStatus: current.classification_status,
        taxCategory: current.tax_category,
      },
    });
  }
}

function mapOverrideRpcError(error, context = {}) {
  const code = String(error?.code || "");
  const message = String(error?.message || error?.details || "");
  const hint = String(error?.hint || "");
  const combined = `${code} ${message} ${hint}`.toLowerCase();
  if (combined.includes("classification_not_found")) {
    return notFoundError("classification_not_found", "Tax classification was not found.", context);
  }
  if (combined.includes("classification_conflict")) {
    return conflictError("classification_conflict", "Classification has changed since it was loaded.", context);
  }
  if (combined.includes("invalid_tax_classification_override") || code === "22023") {
    return validationError("invalid_tax_classification_override", "Invalid tax classification override.", context);
  }
  return new TaxEngineError({
    code: "classification_override_failed",
    message: "Could not apply classification override.",
    status: 500,
    details: context,
    safeToExpose: true,
  });
}

function requireTaxYear(value) {
  const year = normalizeTaxYear(value);
  if (!year) throw validationError("invalid_tax_year", "Tax year must be between 2000 and 2100.", { field: "year" });
  return year;
}

function classificationEventMetadata(before, after, reason) {
  return {
    changedFields: changedFields(before, after),
    before: pickClassificationEventFields(before),
    after: pickClassificationEventFields(after),
    materiality: {
      amount: Math.abs(Number(after?.book_amount ?? before?.book_amount ?? 0)) || null,
      transactionCount: 1,
      classificationBucketChanged: before?.deductibility_status !== after?.deductibility_status || before?.tax_category !== after?.tax_category,
    },
    reason,
  };
}

function changedFields(before = {}, after = {}) {
  return [...new Set([...Object.keys(before || {}), ...Object.keys(after || {})])]
    .filter((field) => before?.[field] !== after?.[field]);
}

function pickClassificationEventFields(row = {}) {
  const fields = ["book_amount", "tax_category", "deductibility_status", "deductible_percent", "deductible_amount", "classification_status"];
  return Object.fromEntries(fields.map((field) => [field, row?.[field]]).filter(([, value]) => value !== undefined));
}

function mergeMetadata(previous, next) {
  return { ...(previous || {}), ...(next || {}) };
}
