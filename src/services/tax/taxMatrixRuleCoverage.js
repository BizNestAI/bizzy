// Preserve the matrix population and its actual calculation evidence. Reviewed
// treatments are evidence about individual transactions, never inferred defaults.
export function buildMatrixRuleCoverage(entries = []) {
  const groups = new Map();
  for (const entry of entries) {
    const row = entry.row || {};
    const category = row.taxCategory || row.tax_category || "needs_review";
    const accountName = row.qboAccountName || row.bookAccount || "Unmapped QuickBooks account";
    const accountId = row.qboAccountId || null;
    const needsInput = !["standard_rule_applied", "standard_rule_estimated_no_action", "reviewed", "excluded"].includes(entry.outcome);
    const reviewed = ["reviewed", "excluded"].includes(entry.outcome);
    const source = needsInput ? "Missing coverage" : reviewed ? "Transaction decision" : "System rule";
    const rawTreatment = row.raw?.taxTreatment || row.raw?.tax_treatment || row.taxTreatment || "";
    const calculationTreatment = typeof rawTreatment === "string" ? rawTreatment
      : typeof rawTreatment?.type === "string" ? rawTreatment.type : "";
    const treatment = String(calculationTreatment).includes("standard_mileage") || row.vehicleElectionEvidence?.method === "standard_mileage"
      ? "Covered by standard mileage; no separate expense deduction"
      : calculationTreatment || row.taxTreatmentLabel || "Treatment unavailable";
    const ruleCode = row.matchedRuleCode || null;
    const percent = needsInput ? null : row.deductiblePercent ?? null;
    const key = JSON.stringify([category, accountId || accountName, source, treatment, percent, ruleCode]);
    const group = groups.get(key) || {
      category, categoryLabel: row.taxCategoryLabel || category, accountName, accountId,
      source, treatment, deductiblePercent: percent, ruleCode,
      businessUsePercent: /business_use|actual_expense/.test(calculationTreatment) && !needsInput ? percent : null,
      transactionIds: [], needsInput,
      attention: needsInput ? entry.reason || entry.reasonCode || "Review tax category, business use, or supporting evidence" : null,
    };
    group.transactionIds.push(String(entry.id));
    groups.set(key, group);
  }
  return [...groups.values()];
}
