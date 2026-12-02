// Deliberately narrow: allocations and protected decisions use dedicated flows.
export function canConfirmSimpleTaxTreatment(row = {}) {
  const status = row.classification_status ?? row.status ?? row.classificationStatus;
  const category = row.tax_category ?? row.taxCategory;
  const percent = row.deductible_percent ?? row.deductiblePercent;
  const metadata = row.metadata || row.raw?.metadata || {};
  const warnings = [...(row.warnings || []), ...(metadata.warnings || [])];
  return status === 'needs_review'
    && ['supplies', 'software_subscriptions'].includes(category)
    && Number(percent) === 100
    && (row.deductibility_status ?? row.deductibilityStatus ?? row.taxTreatment) === 'fully_deductible'
    && Boolean(row.rule_code ?? row.matchedRuleCode)
    && Boolean(row.source_qbo_account_id ?? row.metadata?.source_qbo_account_id ?? row.qboAccountId)
    && !(row.user_override || row.userOverride || row.cpa_override || row.cpaOverride)
    && !row.taxDataUnavailable && metadata.tax_classification_stale !== true
    && !(metadata.auto_blocking_warnings || []).length
    && !warnings.some(code => ['qbo_id_mismatch', 'conflicting_post_status', 'source_conflict', 'missing_qbo_account'].includes(code));
}
