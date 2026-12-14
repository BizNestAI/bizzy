import { isQboPurchaseCredit } from "./qboPurchaseDirection.js";
import crypto from 'node:crypto';

import { reviewedCandidateIdentity, duplicateReviewSignature, isSupportedDuplicateReviewCandidate } from './duplicateReviewEvidence.js';
function fail(code) { throw Object.assign(new Error(code), { code, status: 409 }); }
async function value(query) { const { data, error } = await query; if (error) throw error; return data; }

// This records a duplicate decision, not a second accounting approval. Failed
// preflight recovery continues to use the locked, service-only Recheck RPC.
export async function reviewHandledDuplicate({ db, businessId, transactionId, actorId, accountId, candidates, confirmed, env = 'production' }) {
  if (!actorId) fail('manual_actor_required');
  const staff = await value(db.from('internal_staff_users').select('role,active').eq('user_id', actorId).maybeSingle());
  if (!staff?.active || !['owner_admin', 'accountant', 'operator'].includes(staff.role)) fail('internal_actor_not_authorized');
  if (confirmed !== true) fail('duplicate_risk_acknowledgement_required');
  const c = await value(db.from('transaction_categorizations').select('*').eq('business_id', businessId).eq('transaction_id', transactionId).single());
  if (accountId !== c.final_qbo_account_id) fail('handled_review_account_changed');
  if (c.qbo_txn_id || c.posted_at || c.excluded_at) fail('confirmed_or_posted_transaction_protected');
  if (!['approved', 'auto_approved', 'handled', 'failed'].includes(c.status)) fail('transaction_not_handled');
  const current = c.meta?.qbo_duplicate_candidates || [];
  if (!current.length || !current.every(candidate => (candidates || []).some(shown => duplicateReviewSignature([shown]) === duplicateReviewSignature([candidate])))) fail('duplicate_candidate_changed_review_again');
  if (current.some(x => x.deterministic === true || !isSupportedDuplicateReviewCandidate(x))) fail('duplicate_override_protected_candidate');
  const bank = await value(db.from('bank_transactions').select('*').eq('business_id', businessId).eq('id', transactionId).single());
  if (bank.pending !== false || !['OUTFLOW','INFLOW'].includes(bank.direction) || !Number.isFinite(Number(bank.amount)) || Number(bank.amount) === 0 || (bank.direction === 'INFLOW') !== (Number(bank.amount) > 0) || bank.is_archived || c.is_archived) fail('settled_transaction_required');
  const [intent, job, attempts, matches, commands] = await Promise.all([
    value(db.from('qbo_posted_transactions').select('*').eq('business_id', businessId).eq('transaction_id', transactionId).maybeSingle()),
    value(db.from('bookkeeping_posting_jobs').select('*').eq('business_id', businessId).eq('transaction_id', transactionId).maybeSingle()),
    value(db.from('bookkeeping_post_attempts').select('id').eq('business_id', businessId).eq('transaction_id', transactionId)),
    value(db.from('bank_qbo_matches').select('status').eq('business_id', businessId).eq('bank_transaction_id', transactionId)),
    value(db.from('bookkeeping_interactive_posting_commands').select('*').eq('business_id', businessId).contains('transaction_ids', [transactionId])),
  ]);
  const meta = c.meta || {};
  if (['processing', 'reconciling'].includes(job?.state) || intent?.status === 'processing' || intent?.qbo_txn_id || intent?.response || job?.qbo_txn_id || intent?.processing_started_at || intent?.lease_expires_at || job?.lease_owner || job?.lease_expires_at ||
      attempts.length || matches.some(x => !['rejected', 'reversed', 'superseded'].includes(x.status)) ||
      ['posting_in_progress', 'ambiguous_provider_outcome', 'qbo_write_may_have_occurred', 'posting_reconcile_before_retry', 'matched_existing_qbo', 'existing_qbo_match_confirmed'].some(k => meta[k] === true) ||
      ['provider_write_started_at', 'qbo_write_started_at', 'qbo_receipt_confirmed_at', 'active_operation_id', 'post_intent_id', 'operation_lease_owner'].some(k => meta[k]) ||
      [intent?.last_error, intent?.response_summary].some(x => x?.ambiguous_provider_outcome === true || x?.qbo_write_may_have_occurred === true) ||
      commands.some(x => !['failed', 'cancelled'].includes(x.state) || x.lease_expires_at || x.qbo_receipt_ids?.length || Object.values(x.child_operations || {}).some(Boolean) || x.event_timeline?.some(e => ['qbo_write_started', 'qbo_write_completed', 'receipt_confirmed'].includes(e.event)))) fail('provider_write_ambiguity_requires_review');
  if (intent && !(meta.distinct_charge_schedule && intent.status === 'failed') && !(
    intent.status === 'pending' &&
    (intent.response_summary?.confirmation_required === true || intent.error === 'possible_qbo_duplicate') &&
    ['AMBIGUOUS', 'HIGH_CONFIDENCE_PROBABLE_DUPLICATE', 'LOW_CONFIDENCE_FUZZY'].includes(intent.response_summary?.duplicate_detection_confidence)
  )) fail('provider_write_ambiguity_requires_review');
  const previousDecision = meta.duplicate_override_decision;
  const material = { date: bank.date, amount: Number(bank.amount), direction: bank.direction, plaid_account_id: bank.plaid_account_id };
  const sameMaterial = decision => decision?.business_id === businessId && decision?.transaction_id === transactionId && decision?.selected_qbo_account_id === accountId &&
    decision?.transaction_fingerprint?.date === bank.date && Number(decision?.transaction_fingerprint?.amount) === Number(bank.amount) &&
    decision?.transaction_fingerprint?.direction === bank.direction && decision?.transaction_fingerprint?.plaid_account_id === bank.plaid_account_id;
  // Keep prior v5 decisions only when the complete source material still agrees.
  // Their owner-bound receipts are revalidated below, not trusted from metadata.
  const reusable = [previousDecision, ...(meta.duplicate_review_history || [])].filter(x => x?.decision_version === 5 && sameMaterial(x))
    .flatMap(x => x.reviewed_candidates || []);
  const combined = new Map(reusable.map(x => [reviewedCandidateIdentity(x).id, x]));
  for (const candidate of current) combined.set(reviewedCandidateIdentity(candidate).id, candidate);
  const reviewed = [];
  let oppositeDirectionReceipt = false;
  for (const candidate of combined.values()) {
    const receipts = await value(db.from('qbo_posted_transactions').select('*').eq('business_id', businessId).eq('qbo_env', env).eq('qbo_txn_id', reviewedCandidateIdentity(candidate).id).eq('status', 'posted'));
    if (receipts.length !== 1 || receipts[0].transaction_id === transactionId || !receipts[0].response || (intent && receipts[0].realm_id !== intent.realm_id)) fail('distinct_charge_receipt_not_owned_by_other');
    const receipt = receipts[0];
    const other = await value(db.from('bank_transactions').select('*').eq('business_id', businessId).eq('id', receipt.transaction_id).single());
    const priorOwner = reusable.find(x => reviewedCandidateIdentity(x).id === reviewedCandidateIdentity(candidate).id)?.conflict_transaction_id;
    const shown = (candidates || []).find(x => reviewedCandidateIdentity(x).id === reviewedCandidateIdentity(candidate).id);
    if (priorOwner && priorOwner !== other.id && shown?.conflict_transaction_id !== other.id) fail('duplicate_candidate_owner_changed');
    const identity = reviewedCandidateIdentity(candidate);
    const receiptType = reviewedCandidateIdentity({qbo_txn_type:receipt.qbo_txn_type}).type;
    if (receiptType !== identity.type && !(identity.type === 'creditcardcredit' && receiptType === 'purchase' && isQboPurchaseCredit(receipt.response))) fail('distinct_charge_counterpart_changed');
    const counterpartCredit = identity.type === 'deposit' || identity.type === 'creditcardcredit' || isQboPurchaseCredit(receipt.response);
    const counterpartAmount = (counterpartCredit ? 1 : -1) * Math.abs(Number(bank.amount));
    const counterpartDirection = counterpartCredit ? 'INFLOW' : 'OUTFLOW';
    if (other.pending !== false || other.is_archived || !other.plaid_transaction_id || other.plaid_transaction_id === bank.plaid_transaction_id ||
        other.plaid_account_id !== bank.plaid_account_id || other.plaid_env !== bank.plaid_env || Number(other.amount) !== counterpartAmount || other.direction !== counterpartDirection ||
        identity.date !== other.date || identity.amount_minor !== Math.round(Math.abs(Number(other.amount)) * 100) ||
        String(receipt.response.Id) !== identity.id || receipt.response.TxnDate !== identity.date ||
        Math.round(Number(receipt.response.TotalAmt) * 100) !== identity.amount_minor ||
        (identity.type === 'deposit' ? receipt.response.DepositToAccountRef?.value : receipt.response.AccountRef?.value) !== candidate.source_qbo_account_id) fail('distinct_charge_counterpart_changed');
    oppositeDirectionReceipt ||= counterpartCredit;
    reviewed.push({ ...candidate, consumed_by_another_transaction: true, informational_only: true, conflict_transaction_id: other.id });
  }
  if (c.status === 'failed' && bank.direction === 'OUTFLOW' && !meta.distinct_charge_schedule && !oppositeDirectionReceipt) {
    const preview = await value(db.rpc('inspect_distinct_charge_schedule', { p_business_id: businessId, p_transaction_id: transactionId, p_env: env }));
    if (preview.reason) fail(preview.reason);
    const result = await value(db.rpc('schedule_reviewed_distinct_charge', {
      p_business_id: businessId, p_transaction_id: transactionId, p_actor_id: actorId,
      p_fingerprint: preview.fingerprint, p_idempotency_key: crypto.randomUUID(), p_grace_hours: 24, p_env: env,
    }));
    return { ...result, review_saved: true, message: 'Separate charge confirmed and scheduled for posting. Existing category retained.' };
  }
  const previous = meta.duplicate_override_decision;
  if (previous?.decision_version === 5 && duplicateReviewSignature(previous.reviewed_candidates) === duplicateReviewSignature(reviewed) &&
      reviewed.every(r => previous.reviewed_candidates.some(p => p.qbo_txn_id === r.qbo_txn_id && p.conflict_transaction_id === r.conflict_transaction_id)) &&
      JSON.stringify(previous.transaction_fingerprint) === JSON.stringify(material) && previous.selected_qbo_account_id === accountId) {
    return { ok: true, review_saved: true, reused: true, message: 'Separate charge review already saved. Ready to preview posting.' };
  }
  // Retain Recheck authority only for the same reviewed evidence. A later
  // candidate needs a fresh owner-bound decision; otherwise manual execution
  // repeatedly sees an unreviewed candidate despite the operator confirming it.
  if (meta.distinct_charge_schedule && previous?.decision_version === 4 &&
      duplicateReviewSignature(previous.reviewed_candidates) === duplicateReviewSignature(reviewed)) {
    return { ok: true, review_saved: true, reused: true, post_after: c.post_after, message: 'Separate charge review already saved. Existing posting schedule retained.' };
  }
  const decision = { decision: 'categorize_as_new_despite_duplicate_risk', decision_version: 5, source: 'monthly_review_handled', business_id: businessId,
    transaction_id: transactionId, operator_id: actorId, decided_at: new Date().toISOString(), selected_qbo_account_id: accountId,
    transaction_fingerprint: material, duplicate_risk_acknowledged: true, acknowledgement_text: 'Verified separate settled purchase; the displayed expenses belong to other source charges.', reviewed_candidates: reviewed, reviewed_candidate_ids: reviewed.map(x => x.qbo_txn_id), request_id: crypto.randomUUID() };
  const saved = await value(db.from('transaction_categorizations').update({ meta: { ...meta, duplicate_override_decision: decision,
    duplicate_review_history: [...(meta.duplicate_review_history || []), ...(previous ? [previous] : [])] } })
    .eq('business_id', businessId).eq('transaction_id', transactionId).eq('updated_at', c.updated_at).select('transaction_id'));
  if (!saved.length) fail('duplicate_review_row_changed');
  return { ok: true, review_saved: true, message: 'Separate charge review saved. Ready to preview posting.' };
}
