import { canonicalPostingEligibility } from "./canonicalPostingEligibility.js";
import { reopenedSplitReviewState } from "./splitUndoReviewState.js";
import { postingLeaseAttention } from "./qboPostingLifecycle.js";
import { qboEnvName } from "../../utils/qboEnv.js";
import { statementPendingWorkflowRow } from "./statementPendingAuthority.js";
import { supabase } from "../supabaseAdmin.js";
import { formatPlaidAccountDisplayLabel } from "./postingTraceDisplay.js";
import {
  deriveCreditCardPaymentStatus,
  isConfirmedCreditCardPaymentPairStatus,
  isCreditCardPaymentWorkflow,
} from "./creditCardPaymentStatus.js";
import { classifyAutoPostOperationalScope, getAutoPostPolicy } from "./autoPostControl.js";
import { discoverIncomingDepositQboMatch } from "./incomingDepositMatchService.js";
import { isCashBackRewardCredit, rewardCreditIntent } from "./rewardCreditPolicy.js";
import { detectProcessorSettlementActivity } from "./processorSettlementProfiles.js";
import { classifyBookkeepingLifecycle, derivePostingOutcome } from "./bookkeepingLifecycleClassifier.js";
import { classifyPostingFailure, formatPostingFailureLabel } from "./postingFailureClassification.js";
import {
  detectQuickBooksPaymentsProtectedWorkflow,
  hasExplicitNewTransactionChoice,
  hasAuthoritativeQuickBooksMatch,
  quickBooksPaymentsProtectedMeta,
} from "./quickBooksPaymentsProtectedWorkflow.js";
import { normalizeTransactionResolution } from "./transactionResolutionService.js";
import { requireCanonicalBookkeepingFeedStatus } from "./bookkeepingFeedStatusContract.js";
import { deriveCanonicalBookkeepingWorkflow } from "./bookkeepingPostingActionEligibility.js";
import { isHandledReviewStatus } from "./bookkeepingLifecycleState.js";
import { hasActualProviderWriteBoundary } from "./providerBoundaryEvidence.js";
import { applySpecializedTypeAuthority } from "./specializedTypeAuthority.js";
export { hasActualProviderWriteBoundary } from "./providerBoundaryEvidence.js";

function makeCorrelationId(prefix = "feed") {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function firstDayOfMonth() {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), 1);
}

export function computeRangeStartDate(range) {
  const now = new Date();
  switch (range) {
    case "last_30": {
      const d = new Date(now);
      d.setDate(d.getDate() - 30);
      return d;
    }
    case "last_90": {
      const d = new Date(now);
      d.setDate(d.getDate() - 90);
      return d;
    }
    case "all":
      return null;
    case "this_month":
    default:
      return firstDayOfMonth();
  }
}

export function normalizeBookkeepingDate(d) {
  if (!d) return null;
  const parsed = new Date(d);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString().slice(0, 10);
}

export function rangeStartDateForBookkeeping(rangeParam = "this_month") {
  const rangeStart = computeRangeStartDate(String(rangeParam || "this_month").toLowerCase());
  return rangeStart ? normalizeBookkeepingDate(rangeStart) : null;
}

function resolveRangeStart({ rangeParam = "this_month", rangeStart } = {}) {
  if (rangeStart !== undefined) return normalizeBookkeepingDate(rangeStart);
  return rangeStartDateForBookkeeping(rangeParam);
}

export function matchesTransactionStatusFilter(statusFilter, cat = {}) {
  const statusKey = String(statusFilter || "needs_review").toLowerCase();
  const isCheckTxn = cat?.meta?.is_check === true;
  const lifecycle = classifyBookkeepingLifecycle(cat);
  if (statusKey === "approved") return lifecycle.bucket === "handled";
  if (statusKey === "reconciled") return lifecycle.bucket === "matched";
  if (statusKey === "needs_review" && cat?.status === "auto_approved" && isCheckTxn) return true;
  return lifecycle.bucket === statusKey;
}

function rpcStatusFilter(statusFilter = "needs_review") {
  return requireCanonicalBookkeepingFeedStatus(statusFilter);
}

function normalizeOperatorRequest(row = null) {
  if (!row) return null;
  return {
    id: row.id || null,
    status: row.status || null,
    prompt_text: row.prompt_text || null,
    answer_text: row.answer_text || null,
    selected_intent: row.selected_intent || row.meta?.selected_intent || null,
    answered_at: row.answered_at || null,
    resolved_at: row.resolved_at || null,
  };
}

const INCOMING_DEPOSIT_META_KEYS = [
  "incoming_deposit_match_id",
  "incoming_deposit_match_status",
  "incoming_deposit_confidence_tier",
  "incoming_deposit_reason_codes",
  "incoming_deposit_candidates",
  "incoming_deposit_confirmable",
  "incoming_deposit_confirmability_reason",
  "incoming_deposit_independent_candidate_count",
  "incoming_deposit_match_correlation_id",
];

function stripIncomingDepositReviewForRewardCredit(normalized = {}) {
  if (normalized.meta?.credit_card_inflow_resolution?.resolution_type) return normalized;
  if (!isCashBackRewardCredit(normalized)) return normalized;
  const meta = { ...(normalized.meta || {}) };
  for (const key of INCOMING_DEPOSIT_META_KEYS) delete meta[key];
  const shouldClearBlock = [
    "possible_existing_qbo_match",
    "incoming_deposit_needs_match",
    "match_check_unavailable",
    "incoming_deposit_bank_account_mapping_unverified",
    "incoming_deposit_match_rejected_review_required",
  ].includes(String(meta.post_block_reason || normalized.post_error || ""));
  if (shouldClearBlock) {
    delete meta.post_block_reason;
  }
  const intent = rewardCreditIntent(normalized);
  if (intent) {
    meta.taxonomy_type = intent;
    meta.reward_credit_workflow = "coa_review";
  }
  return {
    ...normalized,
    incoming_deposit_match_id: null,
    incoming_deposit_match_status: null,
    incoming_deposit_confidence_tier: null,
    incoming_deposit_reason_codes: [],
    incoming_deposit_candidates: [],
    incoming_deposit_confirmable: null,
    incoming_deposit_confirmability_reason: null,
    incoming_deposit_independent_candidate_count: null,
    matched_existing_qbo: false,
    post_error: shouldClearBlock ? null : normalized.post_error,
    meta,
    taxonomy_type: intent || normalized.taxonomy_type,
  };
}

export function normalizeBookkeepingTransactionRow(row, cat = {}, acctName = null, operatorRequest = null) {
  cat = applySpecializedTypeAuthority(cat);
  const meta = cat.meta || {};
  const duplicateCandidates = Array.isArray(meta.qbo_duplicate_candidates)
    ? meta.qbo_duplicate_candidates.slice(0, 5).map((candidate) => ({
        qbo_entity_type: candidate?.qbo_txn_type || null,
        qbo_entity_id: candidate?.qbo_txn_id || null,
        txn_date: candidate?.txn_date || null,
        source_qbo_account_id: candidate?.source_qbo_account_id || null,
        destination_qbo_account_id: candidate?.destination_qbo_account_id || null,
        amount_minor: Number.isFinite(Number(candidate?.amount)) ? Math.round(Math.abs(Number(candidate.amount)) * 100) : null,
        currency: "USD",
        document_number: candidate?.document_number || candidate?.doc_number || candidate?.ref_number || null,
        description: candidate?.display_name || candidate?.payee_or_memo || null,
        customer_ref: candidate?.customer_ref || null,
        reason_codes: [
          candidate?.amount_matches ? "amount_match" : null,
          candidate?.date_matches ? "date_match" : null,
          candidate?.account_matches ? "account_match" : null,
          candidate?.payee_matches ? "payee_match" : null,
          candidate?.payee_conflicts ? "payee_conflict" : null,
        ].filter(Boolean),
        consumed_by_another_transaction: typeof candidate?.consumed_by_another_transaction === "boolean" ? candidate.consumed_by_another_transaction : null,
      }))
    : [];
  const explicitResolution = normalizeTransactionResolution(meta.user_selected_resolution);
  const ccPaymentWorkflow = isCreditCardPaymentWorkflow({
    taxonomy_type: meta.taxonomy_type || null,
    cc_payment_rejected: meta.cc_payment_rejected,
    cc_payment_pair_id: meta.cc_payment_pair_id,
    meta,
  });
  const specialCcPayment = Boolean(
    meta.cc_payment_pair_id ||
    explicitResolution === "match_credit_card_payment" ||
    (!explicitResolution && ccPaymentWorkflow)
  );
  const suggestedId = specialCcPayment ? null : cat.suggested_qbo_account_id || null;
  const suggestedName = specialCcPayment ? null : cat.suggested_qbo_account_name || null;
  const finalId = specialCcPayment ? null : cat.final_qbo_account_id || meta.credit_card_inflow_resolution?.destination_qbo_account_id || null;
  const finalName = specialCcPayment ? null : cat.final_qbo_account_name || meta.credit_card_inflow_resolution?.destination_qbo_account_name || null;
  const amount = Number(row.amount || 0);
  const dir = row.direction || (amount < 0 ? "OUTFLOW" : amount > 0 ? "INFLOW" : "UNKNOWN");
  const matchedExistingQbo =
    cat.status === "matched_existing_qbo" ||
    meta.matched_existing_qbo === true ||
    meta.incoming_deposit_match_status === "confirmed";
  const matchedCreditCardPayment =
    meta.taxonomy_type === "cc_payment" &&
    meta.cc_payment_pair_id &&
    isConfirmedCreditCardPaymentPairStatus(meta.cc_payment_pair_status);
  const matchType =
    meta.match_type ||
    (matchedCreditCardPayment ? "credit_card_payment_pair" : matchedExistingQbo ? "qbo_existing_transaction" : null);
  const normalized = {
    id: row.id,
    transactionId: row.id,
    plaidTransactionId: row.plaid_transaction_id || null,
    plaidAccountId: row.plaid_account_id || null,
    plaid_account_id: row.plaid_account_id || null,
    date: row.date,
    vendor: row.counterparty_name || row.merchant_name || "",
    payee: row.counterparty_name || row.merchant_name || "",
    description: row.name || "",
    original_description: row.original_description || row.name || "",
    amount,
    signed_amount: amount,
    direction: dir,
    provider_pending: row.pending === true,
    pending: statementPendingWorkflowRow({ ...row, meta }, { forApproval: true }).pending === true,
    category_primary: row.category_primary || null,
    category_detailed: row.category_detailed || null,
    personal_finance_category: row.personal_finance_category || null,
    currentAccount: acctName,
    bank_account: acctName,
    account_name: row.account_name || null,
    account_official_name: row.account_official_name || null,
    account_mask: row.account_mask || row.mask || null,
    account_type: row.account_type || null,
    account_subtype: row.account_subtype || null,
    institution_name: row.institution_name || row.institution || null,
    suggestedAccountId: suggestedId,
    suggestedAccountName: suggestedName,
    suggested_canonical_account_key: cat.suggested_canonical_account_key || null,
    final_qbo_account_id: finalId,
    final_qbo_account_name: finalName,
    final_canonical_account_key: cat.final_canonical_account_key || null,
    glAccountId: finalId || (isHandledReviewStatus(cat.status) ? null : suggestedId) || null,
    glAccountName: finalName || (isHandledReviewStatus(cat.status) ? null : suggestedName) || null,
    confidence: cat.confidence || null,
    reason: cat.reason || null,
    status: cat.status || "needs_review",
    updated_at: row.updated_at || null,
    payeeSource: row.counterparty_source || null,
    payeeConfidence: row.counterparty_confidence || null,
    canonicalVendorId: row.canonical_vendor_id || null,
    qboEntityType: row.qbo_entity_type || null,
    qboEntityId: row.qbo_entity_id || null,
    is_check: meta.is_check === true,
    check_number: meta.check_number || null,
    vendor_rule_id: meta.vendor_rule_id || null,
    suggestion_source: meta.suggestion_source || null,
    vendor_rule_match_reason: meta.vendor_rule_match_reason || null,
    posted_at: cat.posted_at || null,
    reconciled_at: cat.reconciled_at || null,
    qbo_txn_type: cat.qbo_txn_type || null,
    qbo_txn_id: cat.qbo_txn_id || null,
    incoming_deposit_match_id: meta.incoming_deposit_match_id || null,
    incoming_deposit_match_status: meta.incoming_deposit_match_status || null,
    incoming_deposit_confidence_tier: meta.incoming_deposit_confidence_tier || null,
    incoming_deposit_reason_codes: meta.incoming_deposit_reason_codes || [],
    incoming_deposit_candidates: meta.incoming_deposit_candidates || [],
    incoming_deposit_confirmable: meta.incoming_deposit_confirmable ?? null,
    incoming_deposit_confirmability_reason: meta.incoming_deposit_confirmability_reason || null,
    incoming_deposit_independent_candidate_count: meta.incoming_deposit_independent_candidate_count ?? null,
    processor_fee: meta.processor_fee || null,
    matched_existing_qbo: matchedExistingQbo,
    match_type: matchType,
    post_after: cat.post_after || null,
    post_error: cat.post_error || null,
    last_post_attempt_at: cat.last_post_attempt_at || null,
    excluded_at: cat.excluded_at || meta.excluded_at || null,
    excluded_by: cat.excluded_by || meta.excluded_by || null,
    exclusion_reason: cat.exclusion_reason || meta.exclusion_reason || null,
    pre_exclusion_lifecycle: cat.pre_exclusion_lifecycle || meta.pre_exclusion_lifecycle || null,
    meta: meta ? { ...meta, qbo_duplicate_candidates: duplicateCandidates } : null,
    taxonomy_type: meta.taxonomy_type || null,
    cc_payment_pair_id: meta.cc_payment_pair_id || null,
    cc_payment_pair_role: meta.cc_payment_pair_role || null,
    cc_payment_pair_txn_id: meta.cc_payment_pair_txn_id || null,
    cc_payment_pair_status: meta.cc_payment_pair_status || null,
    cc_payment_pair_confidence: meta.cc_payment_pair_confidence || null,
    cc_payment_bank_qbo_account_id: meta.cc_payment_bank_qbo_account_id || null,
    cc_payment_bank_qbo_account_name: meta.cc_payment_bank_qbo_account_name || null,
    cc_payment_cc_qbo_account_id: meta.cc_payment_cc_qbo_account_id || null,
    cc_payment_cc_qbo_account_name: meta.cc_payment_cc_qbo_account_name || null,
    cc_payment_transfer_target_qbo_account_id: meta.cc_payment_transfer_target_qbo_account_id || null,
    cc_payment_transfer_target_qbo_account_name: meta.cc_payment_transfer_target_qbo_account_name || null,
    cc_payment_pair_counterpart_amount: meta.cc_payment_pair_counterpart_amount ?? null,
    cc_payment_pair_counterpart_date: meta.cc_payment_pair_counterpart_date || null,
    cc_payment_pair_counterpart_account_name: meta.cc_payment_pair_counterpart_account_name || null,
    cc_payment_rejected: meta.cc_payment_rejected === true || meta.taxonomy_override === "not_cc_payment",
    duplicate_risk: meta.duplicate_risk === true || meta.possible_duplicate === true || meta.possible_qbo_duplicate === true || null,
    possible_qbo_duplicate: meta.possible_qbo_duplicate === true,
    qbo_duplicate_detection_confidence: meta.qbo_duplicate_detection_confidence || null,
    qbo_duplicate_candidates: duplicateCandidates,
    relink_status: meta.relink_status || null,
    operator_request: normalizeOperatorRequest(operatorRequest),
    customer_answered: Boolean(operatorRequest?.answer_text && operatorRequest?.status === "answered" && !operatorRequest?.resolved_at),
    customer_response: operatorRequest?.answer_text || null,
    customer_responded_at: operatorRequest?.answered_at || null,
  };
  const processorActivity = detectProcessorSettlementActivity(normalized);
  if (processorActivity?.kind === "fee" && !normalized.processor_fee) {
    normalized.processor_fee = {
      isProbable: true,
      processor: processorActivity.profile?.name || null,
      matchState: normalized.status === "posted" || normalized.qbo_txn_id
        ? "posted_duplicate_review_required"
        : "checking_for_qbo_match",
      evidenceStatus: "unchecked",
      candidates: [],
      selectedCandidateId: null,
      canCreateNewFee: false,
      blockingReason: normalized.status === "posted" || normalized.qbo_txn_id ? "existing_bizzi_posting_receipt" : "fresh_match_check_required",
      lastCheckedAt: null,
    };
  }
  const workflowNormalized = stripIncomingDepositReviewForRewardCredit(normalized);
  // A classifier-only cc_payment tag is not allowed to erase an explicit
  // categorization. Only the authoritative payment workflow owns the account
  // suppression used by the transfer matcher.
  const ccStatus = specialCcPayment ? deriveCreditCardPaymentStatus(workflowNormalized) : null;
  return ccStatus
    ? {
        ...workflowNormalized,
        credit_card_payment_status: ccStatus,
        glAccountId: null,
        glAccountName: null,
        suggestedAccountId: null,
        suggestedAccountName: null,
        final_qbo_account_id: null,
        final_qbo_account_name: null,
      }
    : workflowNormalized;
}

export function normalizeBookkeepingRpcRow(row = {}) {
  const operatorRequest = row.operator_request_id
    ? {
        id: row.operator_request_id,
        status: row.operator_request_status,
        prompt_text: row.operator_prompt_text,
        answer_text: row.operator_answer_text,
        selected_intent: row.operator_selected_intent,
        answered_at: row.operator_answered_at,
        resolved_at: row.operator_resolved_at,
        meta: row.operator_meta,
      }
    : null;
  return normalizeBookkeepingTransactionRow(
    row,
    {
      status: row.cat_status,
      suggested_qbo_account_id: row.suggested_qbo_account_id,
      suggested_qbo_account_name: row.suggested_qbo_account_name,
      suggested_canonical_account_key: row.suggested_canonical_account_key,
      confidence: row.confidence,
      reason: row.reason,
      final_qbo_account_id: row.final_qbo_account_id,
      final_qbo_account_name: row.final_qbo_account_name,
      final_canonical_account_key: row.final_canonical_account_key,
      post_after: row.post_after,
      qbo_txn_id: row.qbo_txn_id,
      qbo_txn_type: row.qbo_txn_type,
      posted_at: row.posted_at,
      reconciled_at: row.reconciled_at,
      post_error: row.post_error,
      last_post_attempt_at: row.last_post_attempt_at,
      excluded_at: row.excluded_at,
      excluded_by: row.excluded_by,
      exclusion_reason: row.exclusion_reason,
      pre_exclusion_lifecycle: row.pre_exclusion_lifecycle,
      meta: row.cat_meta,
    },
    row.account_name || row.account_official_name || null,
    operatorRequest
  );
}

async function fetchPlaidAccountDisplayMap({ db = supabase, businessId, plaidAccountIds = [] } = {}) {
  const ids = Array.from(new Set((plaidAccountIds || []).map((id) => String(id || "").trim()).filter(Boolean)));
  if (!ids.length || !businessId || typeof db?.from !== "function") return new Map();

  const [{ data, error }, { data: mappings, error: mappingError }] = await Promise.all([
    db
      .from("plaid_accounts")
      .select("plaid_account_id,name,official_name,mask,type,subtype")
      .eq("business_id", businessId)
      .in("plaid_account_id", ids),
    db
      .from("plaid_qbo_account_mappings")
      .select("plaid_account_id,qbo_account_id,qbo_account_name,qbo_account_type")
      .eq("business_id", businessId)
      .in("plaid_account_id", ids),
  ]);

  if (error) return new Map();
  const mappingByPlaidId = mappingError
    ? new Map()
    : new Map((mappings || []).map((row) => [String(row.plaid_account_id), row]));

  return new Map((data || []).map((account) => [
    String(account.plaid_account_id),
    (() => {
      const mapping = mappingByPlaidId.get(String(account.plaid_account_id));
      return {
        bank_account: formatPlaidAccountDisplayLabel(account),
        currentAccount: formatPlaidAccountDisplayLabel(account),
        account_name: account.name || null,
        account_official_name: account.official_name || null,
        account_mask: account.mask || null,
        account_type: account.type || null,
        account_subtype: account.subtype || null,
        institution_name: account.institution_name || account.institution || null,
        source_qbo_account_id: mapping?.qbo_account_id || null,
        source_qbo_account_name: mapping?.qbo_account_name || null,
        source_qbo_account_type: mapping?.qbo_account_type || null,
      };
    })(),
  ]));
}

export async function attachCanonicalSplitsForFeed({ db = supabase, businessId, rows = [] } = {}) {
  rows = rows.map(reopenedSplitReviewState);
  const transactionIds = Array.from(new Set(
    rows
      .filter((row) => row?.meta?.taxonomy_type === "split_transaction" || row?.meta?.split_transaction_id)
      .map((row) => String(row.id || row.transactionId || "").trim())
      .filter(Boolean)
  ));
  if (!businessId || !transactionIds.length || typeof db?.from !== "function") return rows;
  const { data, error } = await db
    .from("transaction_splits")
    .select("id,business_id,transaction_id,status,split_type,total_amount_minor,currency,lines,confirmed_at,posted_at,posted_qbo_txn_id,meta")
    .eq("business_id", businessId)
    .in("transaction_id", transactionIds)
    .in("status", ["confirmed", "posted"]);
  if (error) throw error;
  const byTransactionId = new Map();
  for (const split of data || []) {
    const key = String(split.transaction_id || "");
    const previous = byTransactionId.get(key);
    if (!previous || Date.parse(split.confirmed_at || 0) > Date.parse(previous.confirmed_at || 0)) {
      byTransactionId.set(key, split);
    }
  }
  return rows.map((row) => {
    const split = byTransactionId.get(String(row.id || row.transactionId || ""));
    return split ? { ...row, split_transaction: split, split_lines: Array.isArray(split.lines) ? split.lines : [] } : row;
  });
}

async function attachProviderFreePostingPreflight({ db = supabase, businessId, rows = [] } = {}) {
  return Promise.all(rows.map(async row => {
    if (!isHandledForPosting(row) || !matchesTransactionStatusFilter("handled", row) || row.qbo_txn_id || row.posted_at ||
        !["", "split_transaction"].includes(String(row.meta?.taxonomy_type || ""))) {
      return row;
    }
    let result;
    try {
      result = await canonicalPostingEligibility({ db, businessId, transactionId: row.id || row.transactionId, env: qboEnvName, phase: "worker" });
    } catch {
      result = { reason: "canonical_posting_eligibility_unavailable" };
    }
    return { ...row, provider_free_preflight: {
      preview_ready: !result.reason,
      split: result.split === true,
      split_line_count: result.split === true ? result.payload?.Line?.length || 0 : 0,
      qbo_entity_type: result.entity_type || null,
      blocker_code: result.reason || null,
      blocker_reason: result.reason ? String(result.reason).replaceAll("_", " ") : null,
      provider_call_required: false,
    } };
  }));
}

function isHandledForPosting(row = {}) {
  return ["approved", "auto_approved", "failed", "handled"].includes(String(row.status || "").toLowerCase());
}

function buildPostingLifecycleForFeed(row = {}, policy = {}, nowMs = Date.now()) {
  if (row.qbo_txn_id) return null;
  if (!isHandledForPosting(row)) return null;
  // Interactive posting is the newest execution authority. A terminal command
  // must outrank an older scheduled job/categorization projection.
  if (row.interactive_posting_lifecycle) return row.interactive_posting_lifecycle;
  const meta = row.meta || {};
  const job = row.posting_job || {};
  const leaseAttention = postingLeaseAttention(row, nowMs);
  if (leaseAttention) return leaseAttention;
  if (["processing", "reconciling"].includes(job.state)) {
    return { key: job.state === "reconciling" ? "reconciling" : "posting", label: job.state === "reconciling" ? "Checking QuickBooks" : "Posting", tone: "info", detail: "Bizzi is confirming this transaction with QuickBooks." };
  }
  if (row.provider_free_preflight?.preview_ready === false) {
    return {
      key: "posting_setup_incomplete",
      label: "Posting setup incomplete",
      tone: "warning",
      detail: row.provider_free_preflight.blocker_reason || "Complete the required posting setup before scheduling this transaction.",
      technical: { blocking_code: row.provider_free_preflight.blocker_code || "posting_preview_unavailable" },
    };
  }
  if (job.state === "retry_scheduled" && (job.next_attempt_at || job.scheduled_at)) {
    return { key: "retry_scheduled", label: `Retry scheduled for ${new Date(job.next_attempt_at || job.scheduled_at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}`, tone: "warning", detail: "A controlled retry is scheduled.", technical: { job_id: job.id, attempt_count: job.attempt_count, last_error_code: job.last_error_code } };
  }
  const admission=meta.auto_post_admission;
  if(!row.post_after && admission?.version===2 && admission.state==="blocked")return {key:"configuration_blocked",label:`Blocked · ${String(admission.reason||"technical review required").replaceAll("_"," ")}`,tone:"warning",detail:"Resolve the current technical condition before scheduling."};
  if(!row.post_after && (job.blocking_code==="missing_posting_schedule" || ["pending","retry"].includes(admission?.state))){
    if(policy.enabled!==true)return {key:"auto_post_paused",label:"Paused · Auto-post off",tone:"neutral",detail:"No posting deadline is active."};
    const retry=admission?.state!=="pending";
    return {key:retry?"scheduling_retry":"scheduling_pending",label:retry?"Scheduling needs retry":"Scheduling pending",tone:retry?"warning":"neutral",detail:admission?.version===2?"Scheduling rechecks current technical state.":"Existing unscheduled activity requires a separately reviewed scheduling repair."};
  }
  if (job.state === "blocked") {
    if (meta.safe_to_auto_post === true && policy.enabled !== true && job.blocking_code === "missing_posting_schedule") {
      return { key: "ready_auto_post_off", label: "Ready · Auto-post off", tone: "neutral", detail: "Posting eligibility is confirmed. Enable Auto-post to assign a future review-window timestamp." };
    }
    const sourceProblem = ["missing_source_qbo_account", "missing_qbo_account_mapping", "inactive_source_qbo_account"].includes(job.blocking_code);
    const connectionProblem = job.blocking_code === "qbo_authorization_expired";
    return {
      key: "configuration_blocked",
      label: connectionProblem ? "Blocked · Reconnect QuickBooks" : sourceProblem ? "Blocked · Source account needs attention" : `Blocked · ${String(job.blocking_code || "Needs attention").replaceAll("_", " ")}`,
      tone: "danger",
      detail: connectionProblem ? "Renew the QuickBooks connection before posting." : sourceProblem ? "Connect this bank or card account to an active QuickBooks account." : "This transaction needs attention before it can be scheduled.",
      technical: { job_id: job.id, blocking_code: job.blocking_code },
    };
  }
  const postingOutcome = derivePostingOutcome(row, nowMs);
  if (["failed", "blocked", "processing", "queued", "delayed"].includes(postingOutcome.key)) {
    const failure = postingOutcome.key === "failed"
      ? classifyPostingFailure(job.last_error_code || row.post_error || postingOutcome.reason)
      : null;
    return {
      key: postingOutcome.key,
      label: failure ? formatPostingFailureLabel(failure.code) : postingOutcome.label,
      tone: postingOutcome.key === "failed" ? "danger" : ["blocked", "delayed"].includes(postingOutcome.key) ? "warning" : "info",
      detail: postingOutcome.key === "failed"
        ? failure.detail
        : postingOutcome.key === "blocked"
          ? "A safety or evidence check requires review before posting."
          : postingOutcome.key === "delayed"
            ? "The scheduled time has passed. The next healthy worker cycle will recover this transaction."
            : postingOutcome.label,
      technical: {
        reason: failure?.code || postingOutcome.reason,
        last_attempt_at: postingOutcome.lastAttemptAt,
        operation_id: postingOutcome.lastOperationId,
      },
      ...(failure ? { code: failure.code, retryable: failure.retryable } : {}),
    };
  }
  if (row.pending === true) {
    return {
      key: "pending",
      label: "Pending",
      tone: "warning",
      detail: "Plaid transaction is pending and is not ready for approval or QBO posting.",
    };
  }
  const scope = classifyAutoPostOperationalScope({ item: row, bankTxn: row, policy });
  if (!scope.allowed && scope.code === "historical_scope_review_required") {
    return {
      key: "held_historical_backlog",
      label: "Held: historical backlog review",
      tone: "warning",
      detail: "This older handled transaction needs an explicit backlog release before auto-posting.",
    };
  }
  const hasConfirmedSplit = meta?.taxonomy_type === "split_transaction" && meta?.split_transaction_status === "confirmed" && meta?.split_transaction_id;
  if (!row.final_qbo_account_id && !meta?.cc_payment_cc_qbo_account_id && !hasConfirmedSplit) {
    return {
      key: "blocked_missing_final_account",
      label: "Blocked · missing final account",
      tone: "danger",
      detail: "Choose a final QuickBooks account before posting.",
    };
  }
  if (meta.safe_to_auto_post === true && !row.post_after && policy.enabled !== true) {
    return { key: "ready_auto_post_off", label: "Ready · Auto-post off", tone: "neutral", detail: "Posting eligibility is confirmed. Enable Auto-post to assign a future review-window timestamp." };
  }
  const unsupportedTaxonomy = ["transfer_internal", "owner_draw", "owner_contribution", "refund"].includes(
    String(meta.taxonomy_type || "")
  );
  if (unsupportedTaxonomy) {
    return {
      key: "blocked_unsupported_transaction_type",
      label: "Blocked · unsupported transaction type",
      tone: "danger",
      detail: "This transaction type needs review before QuickBooks posting.",
    };
  }
  const looksCcPayment =
    meta.taxonomy_type === "cc_payment" ||
    meta.cc_payment_bank_qbo_account_id ||
    meta.cc_payment_cc_qbo_account_id ||
    meta.cc_payment_mapping_confidence;
  if (
    looksCcPayment &&
    !(
      meta.safe_to_auto_post === true &&
      meta.cc_payment_bank_qbo_account_id &&
      meta.cc_payment_cc_qbo_account_id
    )
  ) {
    return {
      key: "blocked_unsupported_transaction_type",
      label: "Blocked · unsupported transaction type",
      tone: "danger",
      detail: "Credit-card payment rows need a verified source and destination account before posting.",
    };
  }
  const postAfterMs = row.post_after ? Date.parse(row.post_after) : null;
  if (Number.isFinite(postAfterMs)) {
    if (postAfterMs <= nowMs) {
      return {
        key: "ready_to_post",
        label: "Overdue — posting delayed",
        tone: "warning",
        detail: "Eligible for the next QuickBooks posting worker run.",
      };
    }
    return null;
  }
  return null;
}

async function attachPostingJobsForFeed({ db, businessId, rows }) {
  const ids = rows.map((row) => row.id || row.transactionId).filter(Boolean);
  if (!ids.length || typeof db?.from !== "function") return rows;
  const { data, error } = await db
    .from("bookkeeping_posting_jobs")
    .select("id,business_id,transaction_id,queue_name,state,scheduled_at,next_attempt_at,attempt_count,lease_owner,lease_expires_at,blocking_code,last_error_code,qbo_request_id,qbo_txn_id,qbo_txn_type,updated_at")
    .eq("business_id", businessId)
    .in("transaction_id", ids);
  if (error) {
    if (["42P01", "42703"].includes(error.code) || String(error.message || "").includes("does not exist")) return rows;
    throw error;
  }
  const jobs = new Map((data || []).map((job) => [String(job.transaction_id), job]));
  return rows.map((row) => ({ ...row, posting_job: jobs.get(String(row.id || row.transactionId)) || null }));
}

function operationTime(operation = {}) {
  return Date.parse(operation.requested_at || operation.created_at || operation.updated_at || 0) || 0;
}

export function selectLatestInteractivePostingOperation(operations = [], transactionId) {
  return operations
    .filter((operation) => (operation.transaction_ids || []).some((id) => String(id) === String(transactionId)))
    .sort((left, right) => operationTime(right) - operationTime(left))[0] || null;
}

export function interactivePostingLifecycleForFeed(operation = null, transactionId, { nowMs = Date.now() } = {}) {
  if (!operation) return null;
  const result = operation.transaction_results?.[transactionId] || operation.transaction_results?.[String(transactionId)] || null;
  const receiptIds = Array.isArray(operation.qbo_receipt_ids) ? operation.qbo_receipt_ids : [];
  const qboTxnId = result?.qbo_txn_id || null;
  const leaseExpiresAt = Date.parse(operation.lease_expires_at || "");
  const activeLease = Number.isFinite(leaseExpiresAt) && leaseExpiresAt > nowMs;
  const active = ["accepted", "queued", "processing", "claimed"].includes(String(operation.state || "").toLowerCase()) && activeLease;

  if (qboTxnId || receiptIds.length > 0 || result?.posted === true) {
    return {
      key: "posted",
      label: "Posted",
      tone: "good",
      detail: qboTxnId ? `QuickBooks transaction ${qboTxnId}` : "QuickBooks confirmed the transaction.",
      technical: { operation_id: operation.operation_id },
    };
  }
  if (active) {
    return {
      key: "posting",
      label: "Posting",
      tone: "warning",
      detail: "A posting operation is already in progress.",
      technical: { operation_id: operation.operation_id },
    };
  }
  const providerWriteBegan = hasActualProviderWriteBoundary(operation, transactionId);
  if ((result?.ambiguous === true || result?.state === "ambiguous") && providerWriteBegan) {
    return {
      key: "reconciling",
      label: "QuickBooks outcome requires reconciliation",
      tone: "danger",
      detail: result.safe_message || operation.failure_message || "Confirm the QuickBooks outcome before another write.",
      code: "qbo_outcome_ambiguous",
      retryable: false,
      technical: { operation_id: operation.operation_id, original_failure_code: result.internal_reason_code || operation.failure_code || null },
    };
  }
  if ((result?.ambiguous === true || result?.state === "ambiguous") && !providerWriteBegan && !qboTxnId && receiptIds.length === 0 && !activeLease) {
    return {
      key: "failed",
      label: "Posting failed · Posting service error",
      tone: "danger",
      detail: "Bizzi did not reach the QuickBooks write. This posting can be retried safely.",
      code: "posting_internal_failure",
      retryable: true,
      last_attempt_at: operation.terminal_at || operation.updated_at || operation.requested_at || null,
      technical: {
        operation_id: operation.operation_id,
        original_failure_code: result.internal_reason_code || operation.failure_code || null,
        provider_write_started: false,
      },
    };
  }
  if (operation.state === "failed" && result?.retryable === true && result?.ambiguous !== true && !qboTxnId && receiptIds.length === 0 && !activeLease) {
    return {
      key: "failed",
      label: "Posting failed · Posting service error",
      tone: "danger",
      detail: result.safe_message || operation.failure_message || "Bizzi did not reach QuickBooks. This posting can be retried safely.",
      code: "posting_internal_failure",
      retryable: true,
      last_attempt_at: operation.terminal_at || operation.updated_at || operation.requested_at || null,
      technical: { operation_id: operation.operation_id, original_failure_code: result.internal_reason_code || operation.failure_code || null },
    };
  }
  return null;
}

async function attachInteractivePostingOperationsForFeed({ db, businessId, rows, nowMs = Date.now() }) {
  const ids = rows.map((row) => row.id || row.transactionId).filter(Boolean);
  if (!ids.length || typeof db?.from !== "function") return rows;
  const operationQuery = db
    .from("bookkeeping_interactive_posting_commands")
    .select("operation_id,business_id,transaction_ids,requested_at,created_at,updated_at,state,lease_expires_at,terminal_at,failure_code,failure_message,qbo_receipt_ids,transaction_results,event_timeline")
    .eq("business_id", businessId);
  // Lightweight test and compatibility adapters may not implement PostgREST's
  // array-overlap filter. In that case retain the existing feed behavior.
  if (typeof operationQuery?.overlaps !== "function") return rows;
  const { data, error } = await operationQuery.overlaps("transaction_ids", ids)
    .order("requested_at", { ascending: false });
  if (error) {
    if (["42P01", "42703"].includes(error.code) || String(error.message || "").includes("does not exist")) return rows;
    throw error;
  }
  return rows.map((row) => {
    const transactionId = row.id || row.transactionId;
    const operation = selectLatestInteractivePostingOperation(data || [], transactionId);
    const lifecycle = interactivePostingLifecycleForFeed(operation, transactionId, { nowMs });
    return operation ? { ...row, interactive_posting_operation: operation, interactive_posting_lifecycle: lifecycle } : row;
  });
}

function shouldDiscoverIncomingDepositForFeed(row = {}) {
  const amount = Number(row.amount || 0);
  const direction = String(row.direction || "").toUpperCase();
  const incoming = amount > 0 && (direction === "INFLOW" || !direction);
  const processorFee = detectProcessorSettlementActivity(row)?.kind === "fee";
  if (!incoming && !processorFee) return false;
  if (incoming && isCashBackRewardCredit(row)) return false;
  if (row.pending === true || row.status === "posted" || hasAuthoritativeQuickBooksMatch(row)) return false;
  const meta = row.meta || {};
  const matchStatus = String(row.incoming_deposit_match_status || meta.incoming_deposit_match_status || "");
  const rediscoverableStatus = !matchStatus || matchStatus === "unchecked" || matchStatus === "superseded";
  if (!rediscoverableStatus) return false;
  const blockReason = String(meta.post_block_reason || row.post_error || "");
  if (["possible_existing_qbo_match", "match_check_unavailable", "incoming_deposit_bank_account_mapping_unverified", "incoming_deposit_match_rejected_review_required"].includes(blockReason)) return false;
  if (blockReason === "incoming_deposit_needs_match" && !["unchecked", "superseded"].includes(matchStatus)) return false;
  const taxonomy = String(row.taxonomy_type || meta.taxonomy_type || meta.taxonomy_override || "").toLowerCase();
  if (["transfer_internal", "owner_draw", "owner_contribution", "loan_proceeds", "refund", "cc_payment"].includes(taxonomy)) return false;
  const status = String(row.status || "needs_review").toLowerCase();
  return ["needs_review", "uncategorized", ""].includes(status) ||
    (processorFee && ["approved", "auto_approved", "failed", "handled"].includes(status) && !row.qbo_txn_id && !row.posted_at);
}

export function incomingDepositOverlayFromResult(result = {}, row = {}) {
  const candidates = (result.candidates || []).map((candidate) => ({
    qbo_entity_type: candidate.qbo_entity_type,
    qbo_entity_id: candidate.qbo_entity_id,
    qbo_realm_id: candidate.qbo_realm_id || null,
    match_type: candidate.match_type,
    candidate_group_id: candidate.candidate_group_id || null,
    candidate_role: candidate.candidate_role || "primary",
    independent_bank_match: candidate.independent_bank_match !== false,
    primary_qbo_entity_type: candidate.primary_qbo_entity_type || null,
    primary_qbo_entity_id: candidate.primary_qbo_entity_id || null,
    txn_date: candidate.txn_date,
    amount_minor: candidate.amount_minor,
    currency: candidate.currency || null,
    customer_ref: candidate.customer_ref || null,
    invoice_ids: candidate.invoice_ids || [],
    invoice_refs: candidate.invoice_refs || [],
    account_names: candidate.account_names || [],
    description: candidate.description || null,
    processor_key: candidate.processor_key || null,
    processor_name: candidate.processor_name || null,
    bank_account_match: candidate.bank_account_match || null,
    reason_codes: candidate.reason_codes || [],
  }));
  const status = result.status || null;
  const processorActivity = detectProcessorSettlementActivity(row);
  const quickBooksPayments = hasExplicitNewTransactionChoice(row) ? null : detectQuickBooksPaymentsProtectedWorkflow(row);
  const probableProcessorFee = processorActivity?.kind === "fee" || (result.reason_codes || []).some((reason) => String(reason).startsWith("processor:")) ||
    candidates.some((candidate) => candidate.match_type === "qbo_processing_fee_expense");
  const processorMatchState = status === "match_check_unavailable"
    ? "qbo_match_check_unavailable"
    : status === "confirmed"
      ? "confirmed"
      : status === "ambiguous"
        ? "multiple_qbo_matches"
        : candidates.length
          ? "qbo_match_found"
          : status === "candidate" && result.confidence_tier === "tier_4"
            ? "no_existing_qbo_match"
            : null;
  if (status === "candidate" && result.confidence_tier === "tier_4" && !probableProcessorFee) return null;
  const processorFee = probableProcessorFee ? {
    isProbable: true,
    processor: candidates[0]?.processor_name || processorActivity?.profile?.name || null,
    matchState: processorMatchState,
    evidenceStatus: status === "candidate" && result.confidence_tier === "tier_4" ? "fresh_complete" : status,
    candidates,
    selectedCandidateId: null,
    // A zero-result search permits the ordinary guarded approval path.  Creating a
    // replacement fee is a separate, explicit user decision after rejecting a
    // candidate; never infer that permission from an empty search alone.
    canCreateNewFee: !quickBooksPayments && processorMatchState === "no_existing_qbo_match" && row.meta?.processor_fee_new_fee_authorized === true,
    blockingReason: result.confirmability_reason || null,
    lastCheckedAt: result.source_freshness_at || null,
  } : null;
  return {
    incoming_deposit_match_id: result.match?.id || null,
    incoming_deposit_match_status: status,
    incoming_deposit_confidence_tier: result.confidence_tier || null,
    incoming_deposit_reason_codes: result.reason_codes || [],
    incoming_deposit_candidates: candidates,
    incoming_deposit_confirmable: result.confirmable === true,
    incoming_deposit_confirmability_reason: result.confirmability_reason || null,
    incoming_deposit_independent_candidate_count: result.independent_candidate_count ?? candidates.filter((candidate) => candidate.candidate_role !== "supporting").length,
    processor_fee: processorFee,
    post_error: quickBooksPayments
      ? null
      : processorMatchState === "no_existing_qbo_match"
      ? "processor_fee_record_new_required"
      : status === "match_check_unavailable"
      ? "match_check_unavailable"
      : status === "ambiguous"
        ? "incoming_deposit_needs_match"
        : "possible_existing_qbo_match",
    meta: {
      ...quickBooksPaymentsProtectedMeta(row.meta || {}, quickBooksPayments),
      safe_to_auto_post: false,
      post_block_reason: quickBooksPayments
        ? "quickbooks_payments_match_required"
        : processorMatchState === "no_existing_qbo_match"
        ? "processor_fee_record_new_required"
        : status === "match_check_unavailable"
        ? "match_check_unavailable"
        : status === "ambiguous"
          ? "incoming_deposit_needs_match"
          : "possible_existing_qbo_match",
      incoming_deposit_match_id: result.match?.id || null,
      incoming_deposit_match_status: status,
      incoming_deposit_confidence_tier: result.confidence_tier || null,
      incoming_deposit_reason_codes: result.reason_codes || [],
      incoming_deposit_candidates: candidates,
      incoming_deposit_confirmable: result.confirmable === true,
      incoming_deposit_confirmability_reason: result.confirmability_reason || null,
      incoming_deposit_independent_candidate_count: result.independent_candidate_count ?? candidates.filter((candidate) => candidate.candidate_role !== "supporting").length,
      processor_fee: processorFee,
    },
  };
}

async function attachIncomingDepositDiscoveryForFeed({ db, businessId, rows, nowMs }) {
  const targets = rows.filter(shouldDiscoverIncomingDepositForFeed).slice(0, 25);
  if (!targets.length) return rows;
  const overlays = new Map();
  for (const row of targets) {
    const correlationId = makeCorrelationId("incoming-deposit-feed");
    try {
      const result = await discoverIncomingDepositQboMatch({
        db,
        businessId,
        bankTransactionId: row.id,
        actorRole: "feed_candidate_discovery",
        persist: true,
        nowMs,
        correlationId,
      });
      const overlay = incomingDepositOverlayFromResult(result, row);
      if (overlay) overlays.set(String(row.id), overlay);
    } catch (err) {
      console.warn("[bookkeeping-feed][incoming-deposit-discovery]", {
        business_id: businessId,
        bank_transaction_id: row.id,
        correlation_id: correlationId,
        error: { code: err?.code || null, message: err?.message || null },
      });
      const quickBooksPayments = hasExplicitNewTransactionChoice(row) ? null : detectQuickBooksPaymentsProtectedWorkflow(row);
      overlays.set(String(row.id), {
        incoming_deposit_match_status: "match_check_unavailable",
        incoming_deposit_confidence_tier: "unavailable",
        incoming_deposit_reason_codes: ["quickbooks_match_check_temporarily_unavailable", "ordinary_income_posting_blocked"],
        incoming_deposit_candidates: [],
        incoming_deposit_confirmable: false,
        incoming_deposit_confirmability_reason: "match_check_unavailable",
        incoming_deposit_independent_candidate_count: 0,
        processor_fee: detectProcessorSettlementActivity(row)?.kind === "fee" ? {
          isProbable: true,
          processor: detectProcessorSettlementActivity(row)?.profile?.name || null,
          matchState: "qbo_match_check_unavailable",
          evidenceStatus: "unavailable",
          candidates: [],
          selectedCandidateId: null,
          canCreateNewFee: false,
          blockingReason: "match_check_unavailable",
          lastCheckedAt: null,
        } : null,
        post_error: quickBooksPayments ? null : "match_check_unavailable",
        meta: {
          ...quickBooksPaymentsProtectedMeta(row.meta || {}, quickBooksPayments),
          safe_to_auto_post: false,
          post_block_reason: quickBooksPayments ? "quickbooks_payments_match_required" : "match_check_unavailable",
          incoming_deposit_match_status: "match_check_unavailable",
          incoming_deposit_confidence_tier: "unavailable",
          incoming_deposit_reason_codes: ["quickbooks_match_check_temporarily_unavailable", "ordinary_income_posting_blocked"],
          incoming_deposit_candidates: [],
          incoming_deposit_confirmable: false,
          incoming_deposit_confirmability_reason: "match_check_unavailable",
          incoming_deposit_independent_candidate_count: 0,
          processor_fee: detectProcessorSettlementActivity(row)?.kind === "fee" ? {
            isProbable: true,
            processor: detectProcessorSettlementActivity(row)?.profile?.name || null,
            matchState: "qbo_match_check_unavailable",
            evidenceStatus: "unavailable",
            candidates: [],
            selectedCandidateId: null,
            canCreateNewFee: false,
            blockingReason: "match_check_unavailable",
            lastCheckedAt: null,
          } : null,
          incoming_deposit_match_correlation_id: correlationId,
        },
      });
    }
  }
  return rows.map((row) => {
    const overlay = overlays.get(String(row.id));
    return overlay ? { ...row, ...overlay, meta: { ...(row.meta || {}), ...(overlay.meta || {}) } } : row;
  });
}

export async function countBookkeepingTransactions({
  businessId,
  statusFilter = "needs_review",
  accountId = null,
  rangeParam = "this_month",
  rangeStart,
  rangeEnd = null,
  db = supabase,
} = {}) {
  const { data, error } = await db.rpc("count_bookkeeping_transactions_bounded", {
    p_business_id: businessId,
    p_status_filter: rpcStatusFilter(statusFilter),
    p_account_id: accountId || null,
    p_range_start: resolveRangeStart({ rangeParam, rangeStart }),
    p_range_end: normalizeBookkeepingDate(rangeEnd),
  });
  if (error) throw error;
  return Number(data || 0);
}

// Job Costing uses posted Books transactions as the source of truth.
export function normalizePostedBookTransaction(row = {}) {
  const bankMemo =
    row.bank_memo ||
    row.memo ||
    row.transaction_memo ||
    row.plaid_memo ||
    row.original_description ||
    row.originalDescription ||
    row.name ||
    row.description ||
    "";

  return {
    id: row.id,
    transaction_id: row.id,
    date: row.date,
    vendor: row.vendor || row.payee || "",
    payee: row.payee || row.vendor || "",
    description: bankMemo,
    memo: bankMemo,
    bank_memo: bankMemo,
    original_description: row.original_description || row.originalDescription || row.name || row.description || "",
    amount: Number(row.amount || 0),
    direction: row.direction || (Number(row.amount || 0) < 0 ? "OUTFLOW" : "INFLOW"),
    final_qbo_account_id: row.final_qbo_account_id || row.glAccountId || null,
    final_qbo_account_name: row.final_qbo_account_name || row.glAccountName || null,
    gl_account_id: row.final_qbo_account_id || row.glAccountId || null,
    gl_account: row.final_qbo_account_name || row.glAccountName || "Uncategorized",
    qbo_txn_id: row.qbo_txn_id || null,
    qbo_txn_type: row.qbo_txn_type || null,
    posted_at: row.posted_at || null,
    plaid_account_id: row.plaid_account_id || row.plaidAccountId || null,
    status: row.status || "posted",
  };
}

export async function fetchBookkeepingTransactions({
  businessId,
  statusFilter = "needs_review",
  accountId = null,
  rangeParam = "this_month",
  rangeStart,
  rangeEnd = null,
  page = 1,
  pageSize = 25,
  db = supabase,
} = {}) {
  const safePage = Math.max(parseInt(page, 10) || 1, 1);
  const safePageSize = Math.min(Math.max(parseInt(pageSize, 10) || 25, 1), 200);
  const { data, error } = await db.rpc("get_bookkeeping_transactions_bounded", {
    p_business_id: businessId,
    p_status_filter: rpcStatusFilter(statusFilter),
    p_account_id: accountId || null,
    p_range_start: resolveRangeStart({ rangeParam, rangeStart }),
    p_range_end: normalizeBookkeepingDate(rangeEnd),
    p_limit: safePageSize,
    p_offset: (safePage - 1) * safePageSize,
  });
  if (error) throw error;
  const pageRows = data || [];
  let totalCount = pageRows.length ? Number(pageRows[0].total_count || 0) : 0;
  if (!pageRows.length && safePage > 1) {
    totalCount = await countBookkeepingTransactions({
      businessId,
      statusFilter,
      accountId,
      rangeParam,
      rangeStart,
      rangeEnd,
      db,
    });
  }
  // The bounded RPC is transaction-centric and already classifies confirmed
  // payment-pair metadata as Matched. Never append relationship-table legs: it
  // emits a second representation of the same Plaid transaction. The Map is a
  // final exact-ID guard only, not fuzzy visible-field deduplication.
  const rows = [...new Map(pageRows.map((row) => {
    const normalized = normalizeBookkeepingRpcRow(row);
    return [String(normalized.id), normalized];
  })).values()];
  const accountDisplayMap = await fetchPlaidAccountDisplayMap({
    db,
    businessId,
    plaidAccountIds: rows.map((row) => row.plaid_account_id || row.plaidAccountId),
  });
  const accountEnrichedRows = rows.map((row) => {
    const display = accountDisplayMap.get(String(row.plaid_account_id || row.plaidAccountId || ""));
    return display ? { ...row, ...display } : row;
  });
  const splitEnrichedRows = await attachCanonicalSplitsForFeed({ db, businessId, rows: accountEnrichedRows });
  const jobEnrichedRows = await attachPostingJobsForFeed({ db, businessId, rows: splitEnrichedRows });
  const operationEnrichedRows = await attachInteractivePostingOperationsForFeed({ db, businessId, rows: jobEnrichedRows });
  const preflightEnrichedRows = await attachProviderFreePostingPreflight({ db, businessId, rows: operationEnrichedRows });
  let policy = null;
  try {
    policy = await getAutoPostPolicy(db, businessId);
  } catch {
    policy = { enabled: false, policy_columns_available: false };
  }
  const nowMs = Date.now();
  const discoveryRows = await attachIncomingDepositDiscoveryForFeed({
    db,
    businessId,
    rows: preflightEnrichedRows,
    nowMs,
  });
  const enrichedRows = discoveryRows.map((row) => {
    const qboPostingLifecycle = buildPostingLifecycleForFeed(row, policy, nowMs);
    const nextRow = qboPostingLifecycle ? { ...row, qbo_posting_lifecycle: qboPostingLifecycle } : row;
    const workflow = deriveCanonicalBookkeepingWorkflow(nextRow, { nowMs });
    return {
      ...nextRow,
      bookkeeping_workflow: workflow,
      posting_action: workflow.posting_action,
      bookkeeping_next_action: workflow.next_action,
      bookkeeping_action_matrix: workflow.action_matrix,
    };
  });
  return { rows: enrichedRows, totalCount };
}
