import crypto from 'node:crypto';
import { buildCanonicalPostingPreviewFromRows } from './canonicalPostingCompiler.js';
import { reviewedCandidateIdentity, duplicateReviewSignature, isSupportedDuplicateReviewCandidate } from './duplicateReviewEvidence.js';
import { manualPostingRecoveryAction } from './manualPostingRecoveryActions.js';
import { reviewHandledDuplicate } from './handledDuplicateReviewService.js';
import { requestInteractiveTransactionPosting, getInteractivePostingCommandStatus, reconcileInteractivePostingCommandFromReceipts } from './interactivePostingCommandService.js';
import { hasActualProviderWriteBoundary } from './providerBoundaryEvidence.js';
import { qboEnvName } from '../../utils/qboEnv.js';

async function data(query) { const result = await query; if (result.error) throw result.error; return result.data; }
const boundary = command => (command?.qbo_receipt_ids || []).length > 0 || hasActualProviderWriteBoundary(command) ||
  (command?.event_timeline || []).some(e => ['qbo_write_completed', 'receipt_confirmed'].includes(e.event));
const key = c => reviewedCandidateIdentity(c).id;
export function postingEvidenceChanges(before = [], after = []) {
  const old = new Map(before.map(c => [key(c), c])), next = new Map(after.map(c => [key(c), c]));
  return { added: after.filter(c => !old.has(key(c))), removed: before.filter(c => !next.has(key(c))),
    changed: after.filter(c => old.has(key(c)) && (duplicateReviewSignature([old.get(key(c))]) !== duplicateReviewSignature([c]) || old.get(key(c)).conflict_transaction_id !== c.conflict_transaction_id))
      .map(c => ({ before: old.get(key(c)), after: c })) };
}

export async function buildMonthlyReviewPostingPreview({ db, businessId, transactionId, previousCandidates = null }) {
  const [cat, bank, intent, job, commands, matches] = await Promise.all([
    data(db.from('transaction_categorizations').select('*').eq('business_id', businessId).eq('transaction_id', transactionId).single()),
    data(db.from('bank_transactions').select('*').eq('business_id', businessId).eq('id', transactionId).single()),
    data(db.from('qbo_posted_transactions').select('*').eq('business_id', businessId).eq('transaction_id', transactionId).maybeSingle()),
    data(db.from('bookkeeping_posting_jobs').select('*').eq('business_id', businessId).eq('transaction_id', transactionId).maybeSingle()),
    data(db.from('bookkeeping_interactive_posting_commands').select('*').eq('business_id', businessId).contains('transaction_ids', [transactionId]).order('created_at', { ascending: false })),
    data(db.from('bank_qbo_matches').select('*').eq('business_id', businessId).eq('bank_transaction_id', transactionId)),
  ]);
  const command = commands.find(c => c.transaction_ids?.length === 1);
  const meta = cat.meta || {};
  // Compilation is independent of match recovery and receipt ownership reads.
  // Attach rejection handling immediately while those other reads run.
  const canonicalResult = buildCanonicalPostingPreviewFromRows({ db, businessId, transactionId, item: cat, bankTransaction: bank })
    .then(canonical => ({ canonical, compileError: null }), compileError => ({ canonical: null, compileError }));
  const matchFailure = [cat.post_error, meta.post_block_reason, meta.auto_post_block_reason].some(code =>
    ['match_check_unavailable', 'duplicate_check_unavailable', 'incoming_deposit_needs_match', 'retained_posting_blocker'].includes(code));
  let matchRecovery = null;
  if (matchFailure) {
    const result = await db.rpc('prepare_monthly_review_categorized_posting', {
      p_business_id: businessId, p_transaction_id: transactionId, p_account_id: cat.final_qbo_account_id,
      p_actor_id: null, p_apply: false, p_env: qboEnvName,
    });
    if (result.error) throw result.error;
    matchRecovery = result.data;
  }
  const receipt = intent?.status === 'posted' && Boolean(intent.qbo_txn_id);
  const active = matchRecovery?.recoverable !== true && (meta.posting_in_progress === true || ['processing', 'reconciling'].includes(job?.state) ||
    (job?.lease_expires_at && Date.parse(job.lease_expires_at) > Date.now()) || commands.some(c => ['accepted', 'claimed', 'processing', 'posting'].includes(c.state)));
  const uncertain = !receipt && matchRecovery?.recoverable !== true && (Boolean(cat.qbo_txn_id) || meta.ambiguous_provider_outcome === true || meta.posting_reconcile_before_retry === true || meta.qbo_write_may_have_occurred === true ||
    intent?.status === 'processing' || ['qbo_outcome_ambiguous', 'qbo_posting_receipt_update_failed'].includes(cat.post_error) ||
    [intent?.response_summary, intent?.last_error].some(x => x?.qbo_write_may_have_occurred === true || x?.ambiguous_provider_outcome === true) ||
    commands.some(boundary));
  const decision = meta.duplicate_override_decision;
  const materialMatches = !decision?.transaction_fingerprint || (decision.business_id === businessId && decision.transaction_id === transactionId &&
    decision.selected_qbo_account_id === cat.final_qbo_account_id && decision.transaction_fingerprint.date === bank.date &&
    Number(decision.transaction_fingerprint.amount) === Number(bank.amount) && decision.transaction_fingerprint.direction === bank.direction &&
    decision.transaction_fingerprint.plaid_account_id === bank.plaid_account_id);
  const saved = materialMatches ? decision?.reviewed_candidates || [] : [];
  const candidatesById = new Map(saved.filter(c => c.conflict_transaction_id).map(c => [key(c), { ...c, previously_reviewed: true }]));
  for (const candidate of meta.qbo_duplicate_candidates || []) candidatesById.set(key(candidate), candidate);
  const candidates = [];
  const candidateIds = [...candidatesById.keys()];
  const allOwners = candidateIds.length ? await data(db.from('qbo_posted_transactions')
    .select('transaction_id,qbo_txn_id,status,realm_id,qbo_env').eq('business_id', businessId)
    .eq('qbo_env', intent?.qbo_env || 'production').in('qbo_txn_id', candidateIds).eq('status', 'posted')) : [];
  for (const candidate of candidatesById.values()) {
    const owners = allOwners.filter(owner => owner.qbo_txn_id === key(candidate));
    const owner = owners.length === 1 ? owners[0].transaction_id : null;
    const sameEvidence = saved.some(c => duplicateReviewSignature([c]) === duplicateReviewSignature([candidate]) &&
      c.conflict_transaction_id && c.conflict_transaction_id === owner);
    candidates.push({ ...candidate, conflict_transaction_id: owner, consumed_by_another_transaction: Boolean(owner && owner !== transactionId),
      exact_source_receipt: owner === transactionId, review_saved: sameEvidence, owner_ambiguous: owners.length > 1 });
  }
  const { canonical, compileError } = await canonicalResult;
  const code = compileError?.code || cat.post_error || command?.failure_code || job?.blocking_code || '';
  let recovery = manualPostingRecoveryAction(code, { receipt, uncertain, active, matched: matches.some(m => m.status === 'confirmed') || meta.matched_existing_qbo === true || meta.incoming_deposit_match_status === 'confirmed' || cat.status === 'matched_existing_qbo' });
  if (!receipt && !active && !compileError && matchRecovery?.recoverable === true) {
    recovery = { action: 'retry', label: 'Post now', message: 'Post this categorized transaction to the selected GL account.' };
  }
  if (!receipt && !uncertain && !active && !compileError && recovery.action !== 'already_matched' && candidates.length) recovery = candidates.every(c => c.review_saved)
    ? manualPostingRecoveryAction('pre_provider_posting_failure') : manualPostingRecoveryAction('possible_qbo_duplicate');
  if (recovery.action === 'review_candidates' && candidates.some(candidate =>
      candidate.deterministic === true || candidate.exact_source_receipt || candidate.owner_ambiguous ||
      !candidate.consumed_by_another_transaction || !isSupportedDuplicateReviewCandidate(candidate))) {
    recovery = { action: 'resolve_workflow', label: 'Review matching evidence',
      message: 'This candidate needs the matching or reconciliation workflow before a separate posting can be confirmed. Review its receipt ownership and transaction type; this confirmation cannot authorize another write.' };
  }
  const preview = { ...(canonical || { transaction_id: transactionId, date: bank.date, amount: Math.abs(Number(bank.amount)), approved_final_account_id: cat.final_qbo_account_id }),
    recovery: { ...recovery, clear_superseded_match: matchRecovery?.recoverable === true,
      code: matchRecovery?.recoverable === true ? '' : code,
      detail: matchRecovery?.recoverable === true ? null : compileError?.message || command?.failure_message || intent?.last_error?.user_message || null,
      operation_id: command?.operation_id || null, request_id: intent?.request_id || null,
      qbo_txn_id: intent?.qbo_txn_id || cat.qbo_txn_id || null }, candidates, requires_separate_charge_confirmation: recovery.action === 'review_candidates',
    evidence_changes: postingEvidenceChanges(previousCandidates || decision?.reviewed_candidates || [], candidates) };
  // Ignore incidental updated_at churn. Bind the visible accounting shape,
  // material source identity, candidate evidence AND current receipt ownership.
  const { preview_token: ignored, row_version: ignoredVersion, ...shape } = canonical || {};
  void ignored; void ignoredVersion;
  preview.preview_token = crypto.createHash('sha256').update(JSON.stringify({ shape, source: [bank.id, bank.date, bank.amount, bank.direction, bank.plaid_account_id, bank.pending],
    account: cat.final_qbo_account_id, candidates: candidates.map(c => ({ ...reviewedCandidateIdentity(c), owner: c.conflict_transaction_id })),
    receipt: intent?.qbo_txn_id || null, recovery: recovery.action })).digest('hex');
  return preview;
}

export async function submitMonthlyReviewPosting({ db, businessId, transactionId, actorId, body, executeCommand, finalizeReceipt = null }) {
  const actor = actorId ? await data(db.from('internal_staff_users').select('role,active').eq('user_id', actorId).maybeSingle()) : null;
  if (!actor?.active || !['owner_admin', 'accountant', 'operator'].includes(actor.role)) throw Object.assign(new Error('internal_actor_not_authorized'), { code: 'internal_actor_not_authorized', status: 403 });
  const preview = await buildMonthlyReviewPostingPreview({ db, businessId, transactionId, previousCandidates: body.reviewed_candidates || null });
  if (body.reconcile_receipt === true) {
    if (preview.recovery.action !== 'finalize_receipt') return { ok: false, outcome: 'reconciliation_required', preview,
      message: 'No authoritative receipt is saved for this exact source. Reconcile the original request in QuickBooks; no retry or new write was made.' };
    if (preview.recovery.operation_id) await reconcileInteractivePostingCommandFromReceipts({ db, businessId, operationId: preview.recovery.operation_id, finalizeCategorization: finalizeReceipt });
    else {
      if (!finalizeReceipt) ({ finalizeCategorizationAfterQboSuccess: finalizeReceipt } = await import('../../jobs/booksPost.cron.js'));
      const item = await data(db.from('transaction_categorizations').select('*').eq('business_id', businessId).eq('transaction_id', transactionId).single());
      const receipt = await data(db.from('qbo_posted_transactions').select('*').eq('business_id', businessId).eq('transaction_id', transactionId).single());
      await finalizeReceipt({ db, item, businessId, transactionId, requestId: receipt.request_id, qboTxnId: receipt.qbo_txn_id, qboTxnType: receipt.qbo_txn_type, postedAt: receipt.posted_at, manual: true });
    }
    return { ok: true, outcome: 'posted', qbo_reference: preview.recovery.qbo_txn_id, message: 'Existing receipt finalized. No new QuickBooks write.' };
  }
  if (body.confirmed_execution !== true) throw Object.assign(new Error('posting_execution_confirmation_required'), { code: 'posting_execution_confirmation_required', status: 400 });
  if (body.preview_token !== preview.preview_token) return { ok: false, outcome: 'preview_changed', preview, message: 'Posting evidence changed. Review the added, removed or changed records below before confirming.' };
  if (!['retry', 'review_candidates'].includes(preview.recovery.action)) return { ok: false, outcome: 'blocked', preview, message: preview.recovery.message };
  if (preview.approved_final_account_id !== body.approved_final_account_id) return { ok: false, outcome: 'preview_changed', preview, message: 'The approved category changed. Refresh the preview.' };
  if (preview.requires_separate_charge_confirmation && body.separate_charge_confirmed !== true) return { ok: false, outcome: 'confirmation_required', preview, message: 'Confirm Post as a separate charge for the displayed records.' };
  if (preview.candidates.length) await reviewHandledDuplicate({ db, businessId, transactionId, actorId, accountId: preview.approved_final_account_id,
    candidates: preview.candidates, confirmed: true });
  if (preview.recovery.clear_superseded_match) {
    const result = await db.rpc('prepare_monthly_review_categorized_posting', {
      p_business_id: businessId, p_transaction_id: transactionId, p_account_id: preview.approved_final_account_id,
      p_actor_id: actorId, p_apply: true, p_env: qboEnvName,
    });
    if (result.error) throw result.error;
    if (result.data?.recoverable !== true) return { ok: false, outcome: 'preview_changed', message: 'Posting state changed. Refresh the preview.' };
  }
  const previous = !preview.recovery.clear_superseded_match && preview.recovery.operation_id
    ? await data(db.from('bookkeeping_interactive_posting_commands').select('*').eq('business_id', businessId).eq('operation_id', preview.recovery.operation_id).single()) : null;
  const request = await requestInteractiveTransactionPosting({ db, businessId, transactionId, actorId, auditSource: 'monthly_review',
    idempotencyKey: !preview.recovery.clear_superseded_match && previous?.state === 'failed' && !boundary(previous) ? previous.idempotency_key : null });
  const execution = await executeCommand({ operationId: request.operation_id });
  const operation = await getInteractivePostingCommandStatus({ db, businessId, operationId: request.operation_id });
  const outcome = operation.state === 'posted' ? 'posted' : operation.ambiguous ? 'reconciliation_required' : operation.terminal ? 'failed' : 'processing';
  return { ok: outcome === 'posted' || outcome === 'processing', outcome, operation_id: request.operation_id, operation, execution,
    qbo_reference: operation.rows?.[0]?.qbo_txn_id || null, qbo_entity_type: operation.rows?.[0]?.qbo_txn_type || null,
    preview: outcome === 'failed' || outcome === 'reconciliation_required' ? await buildMonthlyReviewPostingPreview({ db, businessId, transactionId, previousCandidates: preview.candidates }) : null,
    message: operation.user_message };
}
