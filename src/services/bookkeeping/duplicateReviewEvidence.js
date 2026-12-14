export function reviewedCandidateIdentity(candidate = {}) {
  const type = String(candidate.qbo_txn_type || candidate.qbo_entity_type || '').toLowerCase();
  return {
    id: String(candidate.qbo_txn_id || candidate.qbo_entity_id || ''),
    type: ['purchase', 'creditcardcharge', 'expense', 'check'].includes(type) ? 'purchase' : type,
    date: candidate.txn_date || null,
    source: candidate.source_qbo_account_id || null,
    destination: candidate.destination_qbo_account_id || null,
    amount_minor: candidate.amount_minor ?? Math.round(Math.abs(Number(candidate.amount)) * 100),
  };
}
export function duplicateReviewSignature(candidates = []) {
  return JSON.stringify(candidates.map(reviewedCandidateIdentity).sort((a, b) => a.id.localeCompare(b.id)));
}
// Saved review covers only the same candidate identities and material evidence.
export function hasCurrentDuplicateReview(row = {}) {
  const decision = row.meta?.duplicate_override_decision;
  const candidates = row.qbo_duplicate_candidates || row.meta?.qbo_duplicate_candidates || [];
  return Boolean(decision && candidates.length && decision.reviewed_candidates?.length &&
    candidates.every(candidate => decision.reviewed_candidates.some(reviewed =>
      duplicateReviewSignature([candidate]) === duplicateReviewSignature([reviewed]))));
}

export function isSupportedDuplicateReviewCandidate(candidate) {
  return ['purchase', 'creditcardcredit', 'deposit'].includes(reviewedCandidateIdentity(candidate).type);
}
