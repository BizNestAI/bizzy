export function deductionTreatmentSummary(item = {}) {
  if (item.needsInput) return "Needs review · confirm how this expense was used";
  const value = item.taxTreatment ?? item.treatment;
  const treatment = typeof value === "string" ? value : typeof value?.type === "string" ? value.type : "";
  if (/standard_mileage|covered by standard mileage/i.test(treatment)) return "Included in mileage deduction";
  if (item.businessUsePercent != null) return `${item.businessUsePercent}% business use`;
  if (/business_use|actual_expense/.test(treatment) && item.deductiblePercent != null) return `${item.deductiblePercent}% business use`;
  if (item.deductiblePercent == null || item.deductiblePercent === "" || !Number.isFinite(Number(item.deductiblePercent))) return "Deduction needs review";
  if (Number(item.deductiblePercent) === 0) return "Not deductible";
  return `${item.deductiblePercent}% deductible`;
}

function sameAccount(left, right) {
  const leftId = left.qboAccountId || left.accountId;
  const rightId = right.qboAccountId || right.accountId;
  if (leftId && rightId) return String(leftId) === String(rightId);
  return String(left.accountName || "").trim().toLowerCase() === String(right.accountName || "").trim().toLowerCase();
}

export function groupDeductionRules({ rules = [], coverage = [] } = {}) {
  const categories = new Map();
  const add = (item, category, reviewed = false) => {
    const key = category || "needs_review";
    if (!categories.has(key)) categories.set(key, { key, label: null, accounts: [], reviewed: [] });
    const group = categories.get(key);
    if (item.categoryLabel) group.label = item.categoryLabel;
    const summary = deductionTreatmentSummary(item);
    const list = reviewed ? group.reviewed : group.accounts;
    const existing = list.find(candidate => sameAccount(candidate, item) && candidate.summary === summary);
    if (existing) {
      existing.transactionCount += Number(item.transactionCount || 0);
      return;
    }
    list.push({ ...item, summary, transactionCount: Number(item.transactionCount || 0) });
  };
  rules.forEach(rule => add({ ...rule, saved: true }, rule.taxCategory));
  (coverage || []).forEach(item => add(item, item.category, item.source === "Transaction decision"));
  return [...categories.values()].sort((a, b) => a.key.localeCompare(b.key));
}
