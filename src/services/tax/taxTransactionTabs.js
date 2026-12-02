import { taxClassificationBucketForDeductions, taxActionOwnerForRow, isSupportedStandardRuleEstimate } from './taxDeductionsLifecycleProjection.js';

export const TAX_TRANSACTION_TABS = Object.freeze(['auto_classified', 'reviewed', 'needs_answer', 'follow_up', 'outside_deductions', 'excluded', 'updating']);

// One mutually exclusive partition drives both badges and row selection.
// Ownership takes precedence over a proposed estimate that still needs review.
function rowTab(row, updatingIds) {
  const bucket = row.classificationBucket || taxClassificationBucketForDeductions(row);
  const owner = row.actionOwner || taxActionOwnerForRow(row);
  if (bucket === 'outside_deductions' || bucket === 'excluded') return bucket;
  if (updatingIds.has(String(row.id || row.transactionId || row.transaction_id)) || ['system_processing', 'system_retry'].includes(owner)) return 'updating';
  if (['user_confirmed', 'bizzi_operator_confirmed', 'accountant_confirmed'].includes(bucket)) return 'reviewed';
  if (owner === 'customer_fact_required') return 'needs_answer';
  if (['bookkeeping_review_required', 'bizzi_tax_mapping_required', 'professional_review_required', 'terminal_system_failure'].includes(owner)) return 'follow_up';
  if (bucket === 'auto_classified' || isSupportedStandardRuleEstimate(row)) return 'auto_classified';
  return 'follow_up';
}

export function countTaxTransactionTabs(rows = [], exactUpdatingIds = []) {
  const updatingIds = new Set(exactUpdatingIds.map(String));
  const counts = Object.fromEntries(TAX_TRANSACTION_TABS.map(tab => [tab, 0]));
  counts.all = rows.length;
  for (const row of rows) counts[rowTab(row, updatingIds)] += 1;
  return counts;
}

export function filterTaxTransactionTabs(rows = [], tab = 'all', exactUpdatingIds = []) {
  if (tab === 'all') return rows;
  const updatingIds = new Set(exactUpdatingIds.map(String));
  return rows.filter(row => rowTab(row, updatingIds) === tab);
}

const STATUS_PRESENTATION = Object.freeze({
  auto_classified: { label: 'Estimated', bucket: 'auto_classified' },
  reviewed: { label: 'Reviewed', bucket: 'user_confirmed' },
  needs_answer: { label: 'Needs input', bucket: 'needs_review' },
  follow_up: { label: 'Needs follow-up', bucket: 'needs_tax_review' },
  outside_deductions: { label: 'Outside deductions', bucket: 'outside_deductions' },
  excluded: { label: 'Excluded', bucket: 'excluded' },
  updating: { label: 'Updating', bucket: 'unclassified' },
});

// Presentation follows the same partition as the filters, without changing
// persisted status or granting reviewed authority to an automatic estimate.
export function taxTransactionStatusPresentation(row, exactUpdatingIds = []) {
  return STATUS_PRESENTATION[rowTab(row, new Set(exactUpdatingIds.map(String)))];
}
