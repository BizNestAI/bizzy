import { categoryResolutionFacts, categoryResolutionTitle } from "./taxCategoryResolution.js";
import { isUncategorizedExpenseAccount } from "./taxQboGlNormalizer.js";
import { vehicleMethodNeedsConfirmation, isVehicleFuelAccount } from "./taxVehicleAuthority.js";
// Tax Deductions UI projection
//
// This module deliberately works from stable posted-transaction identities.
// It is a presentation projection only: it never changes a tax
// classification, a QBO record, or a customer decision. Keeping the
// partition here prevents the Deductions page from comparing the legacy
// coverage aggregates (which overlap) with customer-facing workflow counts.

import { buildTaxQuestionIdentity } from "./taxQuestionSemanticIdentity.js";

export const TAX_DEDUCTIONS_LIFECYCLE_OUTCOMES = Object.freeze({
  REVIEWED: "reviewed",
  STANDARD_RULE_APPLIED: "standard_rule_applied",
  STANDARD_RULE_ESTIMATED_NO_ACTION: "standard_rule_estimated_no_action",
  CUSTOMER_INPUT_REQUIRED: "customer_input_required",
  BOOKKEEPING_EVIDENCE_REQUIRED: "bookkeeping_evidence_required",
  TECHNICAL_UPDATE_PENDING: "technical_update_pending",
  TAX_REVIEW_REQUIRED: "tax_review_required",
  OUTSIDE_DEDUCTIONS: "outside_deductions",
  EXCLUDED: "excluded",
  AMBIGUOUS: "ambiguous",
});

export const TAX_ACTION_OWNERS = Object.freeze({
  SYSTEM_PROCESSING: "system_processing",
  SYSTEM_RETRY: "system_retry",
  CUSTOMER_FACT_REQUIRED: "customer_fact_required",
  BOOKKEEPING_REVIEW_REQUIRED: "bookkeeping_review_required",
  BIZZI_TAX_MAPPING_REQUIRED: "bizzi_tax_mapping_required",
  PROFESSIONAL_REVIEW_REQUIRED: "professional_review_required",
  TERMINAL_SYSTEM_FAILURE: "terminal_system_failure",
  NONE: "none",
});

const OUTCOME_ORDER = Object.freeze(Object.values(TAX_DEDUCTIONS_LIFECYCLE_OUTCOMES));

export function stableTaxTransactionIdentity(row = {}) {
  row = taxRow(row);
  const value = firstValue(
    row.transactionId,
    row.transaction_id,
    row.id,
    row.raw?.transactionId,
    row.raw?.transaction_id,
    row.raw?.id
  );
  return value == null || value === "" ? null : String(value);
}

export function taxScopeForDeductionsRow(row = {}) {
  row = taxRow(row);
  return firstValue(
    row.taxScopeDisposition,
    row.tax_scope_disposition,
    row.raw?.taxScopeDisposition,
    row.raw?.tax_scope_disposition
  ) || null;
}

export function isOutsideDeductionsScope(row = {}) {
  row = taxRow(row);
  const scope = taxScopeForDeductionsRow(row);
  return Boolean(scope && scope !== "expense_cogs_in_matrix" && scope !== "incomplete_or_unresolved");
}

export function taxClassificationBucketForDeductions(row = {}) {
  row = taxRow(row);
  const status = String(firstValue(row.status, row.classificationStatus, row.classification_status) || "").trim().toLowerCase();
  const treatment = String(firstValue(row.taxTreatment, row.deductibilityStatus) || "").trim().toLowerCase();
  const category = String(firstValue(row.taxCategory, row.tax_category, row.raw?.taxCategory, row.raw?.tax_category) || "").trim().toLowerCase();
  const scope = taxScopeForDeductionsRow(row);
  if (scope === "incomplete_or_unresolved") return "technical_evidence_incomplete";
  if (isOutsideDeductionsScope(row)) return "outside_deductions";
  if (status === "failed" || status === "classification_failed") return "failed";
  if (status === "needs_tax_review" || category === "tax_review_holding" || row.raw?.metadata?.is_holding === true) return "needs_tax_review";
  if (status === "unclassified" && (row.raw?.classification_status === "needs_review" || row.raw?.classificationStatus === "needs_review")) return "needs_review";
  if (status === "unclassified" || status === "unsupported" || !status) return "unclassified";
  if (status === "needs_review" || status === "review_required" || ((row.requiresReview === true || row.requires_review === true) && !["user_confirmed", "cpa_confirmed", "accountant_reviewed", "bizzi_operator_confirmed"].includes(status))) return "needs_review";
  if (vehicleMethodNeedsConfirmation(row)) return "needs_review";
  if (status === "cpa_confirmed" || status === "accountant_reviewed" || row.cpaOverride === true || row.cpa_override === true) return "accountant_confirmed";
  if (status === "bizzi_operator_confirmed") return "bizzi_operator_confirmed";
  if (status === "user_confirmed" || row.userOverride === true || row.user_override === true) return "user_confirmed";
  if (status === "cpa_confirmed" || status === "accountant_reviewed" || row.cpaOverride === true || row.cpa_override === true) return "accountant_confirmed";
  if (status === "auto_classified" || status === "system_confirmed") return "auto_classified";
  if (status === "excluded" || treatment === "excluded") return "excluded";
  if (row.requiresReview === true || status === "needs_review" || status === "review_required" || treatment === "needs_review") return "needs_review";
  return "auto_classified";
}

export function hasStableTaxRuleEvidence(row = {}) {
  row = taxRow(row);
  const source = String(firstValue(
    row.classificationSource,
    row.classification_source,
    row.source,
    row.raw?.source,
    row.raw?.classification?.source
  ) || "").toLowerCase();
  return source === "rule_engine" || Boolean(firstValue(
    row.matchedRuleCode,
    row.matched_rule_code,
    row.ruleCode,
    row.rule_code,
    row.raw?.matched_rule_code,
    row.raw?.rule_code,
    row.raw?.classification?.rule_code
  ));
}

export function taxDecisionTypeForRow(row = {}) {
  row = taxRow(row);
  if (isOutsideDeductionsScope(row) || taxScopeForDeductionsRow(row) !== "expense_cogs_in_matrix") return null;
  if (hasUncategorizedExpenseAccount(row)) return null;
  const category = String(firstValue(row.taxCategory, row.tax_category) || "").toLowerCase();
  const account = String(firstValue(row.qboAccountName, row.bookAccount, row.raw?.qboAccountName, row.raw?.source_qbo_account_name) || "").toLowerCase();
  const ruleCode = String(firstValue(row.matchedRuleCode, row.ruleCode, row.raw?.matched_rule_code, row.raw?.rule_code, row.raw?.classification?.rule_code) || "").toLowerCase();
  const treatment = String(firstValue(row.taxTreatment, row.raw?.tax_treatment?.type, row.raw?.classification?.tax_treatment?.type) || "").toLowerCase();

  // Fuel uses the vehicle workflow even when a historical classification is unresolved.
  if (isVehicleFuelAccount(account)) return "vehicle_method";

  // Generic Rent needs a dedicated commercial-premises/home-office authority.
  // Account or merchant text alone must never create an allocation question.
  if (category.includes("rent") || ruleCode.includes("rent_review") || treatment.includes("rent_review") || /\b(rent|lease)\b/.test(account)) {
    return "rent_treatment";
  }
  if (["unclassified", "unresolved", "unknown", "needs_review"].includes(category)) return "category_confirmation";

  if (category.includes("vehicle") || ruleCode.includes("vehicle") || treatment.includes("vehicle") || /\b(gas|fuel|auto|vehicle)\b/.test(account)) {
    return "vehicle_method";
  }
  if (category.includes("utilities") || ruleCode.includes("utilities") || treatment.includes("utilities_review") || /\b(phone|telephone|cell|mobile|electric|electricity|internet|utility)\b/.test(account)) {
    return "business_use_percent";
  }
  if (category.includes("business_meals") || category.includes("travel_transportation") || category.includes("business_travel") || ruleCode.includes("meals") || ruleCode.includes("transportation") || ruleCode.includes("travel")) {
    return "business_use_confirmation";
  }
  return null;
}

export function requiresCustomerTaxDecision(row = {}) {
  return taxClassificationBucketForDeductions(row) === "needs_review" && Boolean(taxDecisionTypeForRow(row));
}

export function isSupportedStandardRuleEstimate(row = {}) {
  row = taxRow(row);
  if (hasUncategorizedExpenseAccount(row)) return false;
  if (taxClassificationBucketForDeductions(row) !== "needs_review") return false;
  if (taxScopeForDeductionsRow(row) !== "expense_cogs_in_matrix") return false;
  if (!hasStableTaxRuleEvidence(row) || requiresCustomerTaxDecision(row)) return false;
  const warnings = Array.isArray(row.warnings) ? row.warnings : Array.isArray(row.raw?.warnings) ? row.raw.warnings : [];
  const contradictory = warnings.some((warning) => ["qbo_id_mismatch", "conflicting_post_status", "source_conflict", "missing_qbo_account"].includes(String(warning || "").toLowerCase()));
  const category = String(firstValue(row.taxCategory, row.tax_category) || "").toLowerCase();
  const treatment = String(firstValue(row.taxTreatment, row.raw?.tax_treatment?.type, row.raw?.classification?.tax_treatment?.type) || "").toLowerCase();
  const ruleCode = String(firstValue(row.matchedRuleCode, row.ruleCode, row.raw?.matched_rule_code, row.raw?.rule_code, row.raw?.classification?.rule_code) || "").toLowerCase();
  const account = String(firstValue(row.qboAccountName, row.bookAccount, row.raw?.qboAccountName, row.raw?.source_qbo_account_name) || "").toLowerCase();
  const unresolvedRent = category.includes("rent") || ruleCode.includes("rent_review") || treatment.includes("rent_review") || /\b(rent|lease)\b/.test(account);
  return !contradictory && !unresolvedRent && category !== "tax_review_holding" && !treatment.includes("holding");
}

export function taxDeductionsLifecycleOutcomeForRow(row = {}) {
  const bucket = taxClassificationBucketForDeductions(row);
  if (bucket === "outside_deductions") return TAX_DEDUCTIONS_LIFECYCLE_OUTCOMES.OUTSIDE_DEDUCTIONS;
  if (bucket === "excluded") return TAX_DEDUCTIONS_LIFECYCLE_OUTCOMES.EXCLUDED;
  if (bucket === "technical_evidence_incomplete" || bucket === "unclassified") return TAX_DEDUCTIONS_LIFECYCLE_OUTCOMES.BOOKKEEPING_EVIDENCE_REQUIRED;
  if (bucket === "failed") return TAX_DEDUCTIONS_LIFECYCLE_OUTCOMES.TECHNICAL_UPDATE_PENDING;
  if (bucket === "needs_tax_review") return TAX_DEDUCTIONS_LIFECYCLE_OUTCOMES.TAX_REVIEW_REQUIRED;
  if (["user_confirmed", "accountant_confirmed", "bizzi_operator_confirmed"].includes(bucket)) return TAX_DEDUCTIONS_LIFECYCLE_OUTCOMES.REVIEWED;
  if (hasUncategorizedExpenseAccount(row)) return TAX_DEDUCTIONS_LIFECYCLE_OUTCOMES.BOOKKEEPING_EVIDENCE_REQUIRED;
  if (bucket === "auto_classified") return TAX_DEDUCTIONS_LIFECYCLE_OUTCOMES.STANDARD_RULE_APPLIED;
  if (isSupportedStandardRuleEstimate(row)) return TAX_DEDUCTIONS_LIFECYCLE_OUTCOMES.STANDARD_RULE_ESTIMATED_NO_ACTION;
  if (requiresCustomerTaxDecision(row)) return TAX_DEDUCTIONS_LIFECYCLE_OUTCOMES.CUSTOMER_INPUT_REQUIRED;
  return TAX_DEDUCTIONS_LIFECYCLE_OUTCOMES.AMBIGUOUS;
}

// Server-owned ownership projection. Callers may attach a tenant-scoped
// `runItem` projection; raw worker/database errors are deliberately ignored.
export function taxActionOwnerForRow(row = {}) {
  row = taxRow(row);
  const runState = String(row.runItem?.lifecycleState || row.runItem?.lifecycle_state || "").toLowerCase();
  if (["queued", "processing"].includes(runState)) return TAX_ACTION_OWNERS.SYSTEM_PROCESSING;
  if (["retry_scheduled", "failed_retryable"].includes(runState) && (row.runItem?.nextRetryAt || row.runItem?.next_retry_at)) return TAX_ACTION_OWNERS.SYSTEM_RETRY;
  if (runState === "failed_terminal") return TAX_ACTION_OWNERS.TERMINAL_SYSTEM_FAILURE;
  if (hasUncategorizedExpenseAccount(row) && !isOutsideDeductionsScope(row)
    && !["excluded", "user_confirmed", "bizzi_operator_confirmed", "accountant_confirmed"].includes(taxClassificationBucketForDeductions(row))) {
    return TAX_ACTION_OWNERS.BOOKKEEPING_REVIEW_REQUIRED;
  }
  if (runState === "blocked_customer_fact") return TAX_ACTION_OWNERS.CUSTOMER_FACT_REQUIRED;
  if (runState === "blocked_bookkeeping") return TAX_ACTION_OWNERS.BOOKKEEPING_REVIEW_REQUIRED;
  if (runState === "blocked_tax_mapping") return TAX_ACTION_OWNERS.BIZZI_TAX_MAPPING_REQUIRED;
  if (runState === "blocked_professional_review") return TAX_ACTION_OWNERS.PROFESSIONAL_REVIEW_REQUIRED;

  if (isOutsideDeductionsScope(row) || ["excluded", "user_confirmed", "bizzi_operator_confirmed", "accountant_confirmed", "auto_classified"].includes(taxClassificationBucketForDeductions(row))) {
    return TAX_ACTION_OWNERS.NONE;
  }
  if (requiresCustomerTaxDecision(row)) return TAX_ACTION_OWNERS.CUSTOMER_FACT_REQUIRED;
  if (isSupportedStandardRuleEstimate(row)) return TAX_ACTION_OWNERS.NONE;

  const warnings = new Set((row.warnings || row.raw?.warnings || []).map((value) => String(value || "").toLowerCase()));
  const qboAccountId = firstValue(row.qboAccountId, row.qbo_account_id, row.raw?.qboAccountId, row.raw?.source_qbo_account_id);
  const reasonCode = String(firstValue(row.reasonCode, row.reason_code, row.raw?.reason_code, row.raw?.metadata?.reason_code, row.raw?.metadata?.fallback_reason) || "").toLowerCase();
  const bookkeepingIncomplete = !qboAccountId || ["missing_qbo_account", "qbo_id_mismatch", "conflicting_post_status", "source_conflict", "unsupported_bookkeeping_account_type"].some((code) => warnings.has(code) || reasonCode === code);
  if (bookkeepingIncomplete) return TAX_ACTION_OWNERS.BOOKKEEPING_REVIEW_REQUIRED;
  if (["no_matching_deduction_rule", "no_matching_rule", "tax_mapping_required"].includes(reasonCode) || taxClassificationBucketForDeductions(row) === "unclassified") {
    return TAX_ACTION_OWNERS.BIZZI_TAX_MAPPING_REQUIRED;
  }
  if (taxClassificationBucketForDeductions(row) === "failed") return TAX_ACTION_OWNERS.TERMINAL_SYSTEM_FAILURE;
  return TAX_ACTION_OWNERS.PROFESSIONAL_REVIEW_REQUIRED;
}

export function buildTaxDecisionIdentity({ businessId, taxYear, row = {}, decisionType = taxDecisionTypeForRow(row) } = {}) {
  row = taxRow(row);
  return buildTaxQuestionIdentity({ businessId, taxYear, row, decisionType }).id;
}

export function buildTaxDeductionsLifecycleProjection({ rows = [], businessId = null, taxYear = null } = {}) {
  const canonical = new Map();
  const missingIdentityRows = [];
  const duplicateIdentityRows = [];
  for (const rawRow of rows || []) {
    const row = taxRow(rawRow);
    const id = stableTaxTransactionIdentity(row);
    if (!id) {
      missingIdentityRows.push(rawRow);
      continue;
    }
    if (canonical.has(id)) {
      duplicateIdentityRows.push({ id, row });
      continue;
    }
    canonical.set(id, row);
  }

  const entries = [];
  const counts = Object.fromEntries(OUTCOME_ORDER.map((outcome) => [outcome, 0]));
  const idsByOutcome = Object.fromEntries(OUTCOME_ORDER.map((outcome) => [outcome, []]));
  for (const [id, row] of canonical) {
    const outcome = taxDeductionsLifecycleOutcomeForRow(row);
    const decisionType = outcome === TAX_DEDUCTIONS_LIFECYCLE_OUTCOMES.CUSTOMER_INPUT_REQUIRED ||
      (outcome === TAX_DEDUCTIONS_LIFECYCLE_OUTCOMES.REVIEWED && taxDecisionTypeForRow(row))
      ? taxDecisionTypeForRow(row)
      : null;
    const decisionId = decisionType ? buildTaxDecisionIdentity({ businessId, taxYear, row, decisionType }) : null;
    const actionOwner = taxActionOwnerForRow(row);
    const entry = { id, row, outcome, actionOwner, decisionType, decisionId };
    entries.push(entry);
    counts[outcome] += 1;
    idsByOutcome[outcome].push(id);
  }

  const decisionGroups = buildDecisionGroups({ entries, businessId, taxYear });
  const counted = OUTCOME_ORDER.reduce((sum, outcome) => sum + counts[outcome], 0);
  return {
    entries,
    entriesById: new Map(entries.map((entry) => [entry.id, entry])),
    counts,
    idsByOutcome,
    decisionGroups,
    activeDecisionGroups: decisionGroups.filter((group) => group.pendingCount > 0 && !isVehicleFuelAccount(group.qboAccountName)),
    completedDecisionGroups: decisionGroups.filter((group) => group.pendingCount === 0 && group.reviewedCount > 0),
    sourceRowCount: Array.isArray(rows) ? rows.length : 0,
    canonicalCount: entries.length,
    counted,
    missingIdentityRows,
    duplicateIdentityRows,
    conservation: {
      sourceRows: Array.isArray(rows) ? rows.length : 0,
      canonicalStableIds: entries.length,
      counted,
      duplicateIdentityCount: duplicateIdentityRows.length,
      missingIdentityCount: missingIdentityRows.length,
      isConserved: missingIdentityRows.length === 0 && duplicateIdentityRows.length === 0 && counted === entries.length,
    },
  };
}

function taxRow(row) {
  return row != null && typeof row === "object" && !Array.isArray(row) ? row : {};
}

function hasUncategorizedExpenseAccount(row) {
  return isUncategorizedExpenseAccount(firstValue(row.qboAccountName, row.bookAccount, row.source_qbo_account_name,
    row.raw?.qboAccountName, row.raw?.source_qbo_account_name, row.raw?.classification?.source_qbo_account_name,
    row.metadata?.source_qbo_account_name));
}

// The former dashboard combined coverage counters with source-snapshot
// counters.  They are useful operational diagnostics, but they are not a
// customer lifecycle partition.  Keep the reconciliation explicit so callers
// can disclose why a legacy aggregate differs rather than masking a row.
export function reconcileLegacyTaxCoverage({
  legacyReviewRequired = 0,
  legacyUnresolved = 0,
  projection,
} = {}) {
  const counts = projection?.counts || {};
  const customerInput = Number(counts[TAX_DEDUCTIONS_LIFECYCLE_OUTCOMES.CUSTOMER_INPUT_REQUIRED] || 0);
  const bookkeeping = Number(counts[TAX_DEDUCTIONS_LIFECYCLE_OUTCOMES.BOOKKEEPING_EVIDENCE_REQUIRED] || 0);
  return {
    legacyReviewRequired: Number(legacyReviewRequired || 0),
    customerInput,
    supportedRuleEstimateNoAction: Number(counts[TAX_DEDUCTIONS_LIFECYCLE_OUTCOMES.STANDARD_RULE_ESTIMATED_NO_ACTION] || 0),
    reviewDifference: Math.max(0, Number(legacyReviewRequired || 0) - customerInput),
    legacyUnresolved: Number(legacyUnresolved || 0),
    bookkeepingEvidence: bookkeeping,
    unresolvedDifference: Math.max(0, Number(legacyUnresolved || 0) - bookkeeping),
  };
}

function buildDecisionGroups({ entries, businessId, taxYear }) {
  const groups = new Map();
  for (const entry of entries) {
    if (!entry.decisionId) continue;
    const row = entry.row;
    const semanticIdentity = buildTaxQuestionIdentity({ businessId, taxYear, row, decisionType: entry.decisionType });
    const existing = groups.get(entry.decisionId) || {
      id: entry.decisionId,
      businessId,
      taxYear,
      decisionType: entry.decisionType,
      ...(["category_confirmation", "rent_treatment"].includes(entry.decisionType) ? {
        resolutionFacts: categoryResolutionFacts(row),
        resolutionTitle: categoryResolutionTitle(categoryResolutionFacts(row), entry.decisionType),
      } : {}),
      qboAccountId: firstValue(row.qboAccountId, row.raw?.qboAccountId, row.raw?.source_qbo_account_id, null),
      qboAccountName: firstValue(row.qboAccountName, row.bookAccount, row.raw?.qboAccountName, row.raw?.source_qbo_account_name, "Unmapped QuickBooks account"),
      semanticManifest: semanticIdentity.manifest,
      semanticFingerprint: semanticIdentity.semanticFingerprint,
      ruleVersions: new Set(),
      rows: [],
      pendingRows: [],
      reviewedRows: [],
      protectedPendingRows: [],
      months: new Set(),
      grossAmount: 0,
      estimatedDeductibleAmount: 0,
      actionableGrossAmountCents: 0,
      actionableEstimatedDeductibleAmountCents: 0,
      latestDecisionAt: null,
      currentDeductiblePercent: null,
    };
    existing.ruleVersions.add(String(firstValue(row.ruleVersion, row.raw?.rule_version, row.raw?.classification?.rule_version, row.matchedRuleCode, row.ruleCode, row.taxTreatment, "unversioned")));
    existing.rows.push(row);
    const protectedPending = entry.outcome === TAX_DEDUCTIONS_LIFECYCLE_OUTCOMES.CUSTOMER_INPUT_REQUIRED && (row.userOverride === true || row.user_override === true || row.cpaOverride === true || row.cpa_override === true);
    if (protectedPending) existing.protectedPendingRows.push(row);
    if (entry.outcome === TAX_DEDUCTIONS_LIFECYCLE_OUTCOMES.CUSTOMER_INPUT_REQUIRED && !protectedPending) {
      existing.pendingRows.push(row);
      const amountCents = moneyToCents(row.amount ?? row.absoluteAmount ?? row.signedAmount);
      existing.actionableGrossAmountCents += Math.abs(amountCents);
      const pendingPercent = numberOrNull(row.deductiblePercent);
      if (pendingPercent != null) existing.actionableEstimatedDeductibleAmountCents += Math.round(Math.abs(amountCents) * (pendingPercent / 100));
    }
    if (entry.outcome === TAX_DEDUCTIONS_LIFECYCLE_OUTCOMES.REVIEWED) existing.reviewedRows.push(row);
    const month = String(firstValue(row.date, row.transactionDate, row.transaction_date) || "").slice(0, 7);
    if (/^\d{4}-\d{2}$/.test(month)) existing.months.add(month);
    existing.grossAmount += Math.abs(number(row.amount ?? row.absoluteAmount ?? row.signedAmount));
    const percent = numberOrNull(row.deductiblePercent);
    if (percent != null) existing.estimatedDeductibleAmount += Math.abs(number(row.amount ?? row.absoluteAmount ?? row.signedAmount)) * (percent / 100);
    if (percent != null && existing.currentDeductiblePercent == null) existing.currentDeductiblePercent = percent;
    const changedAt = firstValue(row.override?.lastChangedAt, row.raw?.override?.lastChangedAt, row.raw?.updatedAt, row.raw?.updated_at, row.updatedAt, row.updated_at);
    if (changedAt && (!existing.latestDecisionAt || String(changedAt) > String(existing.latestDecisionAt))) existing.latestDecisionAt = changedAt;
    groups.set(entry.decisionId, existing);
  }
  return [...groups.values()]
    .map((group) => {
      const actionableTransactionIds = uniqueStableTaxTransactionIds(group.pendingRows);
      const alreadyResolvedTransactionIds = uniqueStableTaxTransactionIds(group.reviewedRows);
      const categoryTransactionIds = uniqueStableTaxTransactionIds(group.rows);
      const actionableTransactionCount = actionableTransactionIds.length;
      const protectedUnresolvedCount = uniqueStableTaxTransactionIds(group.protectedPendingRows).length;
      const alreadyResolvedCount = alreadyResolvedTransactionIds.length;
      const categoryTransactionCount = categoryTransactionIds.length;
      const explicitlyExcludedCount = 0;
      return {
        ...group,
        ruleVersions: [...group.ruleVersions].sort(),
        pendingCount: actionableTransactionCount,
        reviewedCount: alreadyResolvedCount,
        protectedUnresolvedCount,
        transactionCount: categoryTransactionCount,
        categoryTransactionCount,
        actionableTransactionCount,
        alreadyResolvedCount,
        explicitlyExcludedCount,
        stableTransactionIds: {
          category: categoryTransactionIds,
          actionable: actionableTransactionIds,
          alreadyResolved: alreadyResolvedTransactionIds,
          explicitlyExcluded: [],
        },
        populationConservation: {
          categoryTransactionCount,
          actionableTransactionCount,
          alreadyResolvedCount,
          explicitlyExcludedCount,
          protectedUnresolvedCount,
          isConserved: categoryTransactionCount === actionableTransactionCount + alreadyResolvedCount + explicitlyExcludedCount + protectedUnresolvedCount,
        },
        months: [...group.months].sort(),
        grossAmount: roundMoney(group.grossAmount),
        estimatedDeductibleAmount: roundMoney(group.estimatedDeductibleAmount),
        actionableGrossAmountCents: group.actionableGrossAmountCents,
        actionableEstimatedDeductibleAmountCents: group.actionableEstimatedDeductibleAmountCents,
        state: actionableTransactionCount + protectedUnresolvedCount > 0 ? "needs_input" : "reviewed",
      };
    })
    .sort((a, b) => b.pendingCount - a.pendingCount || b.transactionCount - a.transactionCount || String(a.qboAccountName).localeCompare(String(b.qboAccountName)));
}

function uniqueStableTaxTransactionIds(rows = []) {
  return [...new Set(rows.map(stableTaxTransactionIdentity).filter(Boolean))];
}

function firstValue(...values) {
  return values.find((value) => value != null && value !== "");
}

function number(value) {
  const normalized = Number(value);
  return Number.isFinite(normalized) ? normalized : 0;
}

function numberOrNull(value) {
  if (value == null || value === "") return null;
  const normalized = Number(value);
  return Number.isFinite(normalized) ? normalized : null;
}

function roundMoney(value) {
  return Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;
}

function moneyToCents(value) {
  const normalized = Number(value);
  return Number.isFinite(normalized) ? Math.round(normalized * 100) : 0;
}
