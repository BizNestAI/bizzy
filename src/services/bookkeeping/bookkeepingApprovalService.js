import { qboEnvName } from "../../utils/qboEnv.js";
import { isReopenedSplitDecision } from "./splitUndoReviewState.js";
import { resetReopenedSplitDecision } from "./resetReopenedSplitDecision.js";
import { statementPendingWorkflowRow, isStatementPendingState } from "./statementPendingAuthority.js";
import { buildExpenseRefundTreatment, isExpenseRefundSelection } from "./expenseRefundTreatment.js";
import { deterministicStatementCreditDecision } from "./rewardCreditPolicy.js";
/* global process */
import crypto from "node:crypto";
import { supabase as defaultSupabase } from "../supabaseAdmin.js";
import { learnVendorRuleFromTransaction } from "./vendorRuleLearner.js";
import { isCheck } from "./checkDetector.js";
import { getBookkeepingStartDate, getTransactionsOutsideActiveBookkeepingScope } from "./bookkeepingScope.js";
import { computePostAfterForAutoPost, getAutoPostToQuickBooks } from "./autoPostControl.js";
import {
  confirmCreditCardPaymentPairForTransaction,
  createManualCreditCardPaymentPair,
  linkCategorizationToCreditCardPair,
} from "./creditCardPaymentPairService.js";
import { fetchChartOfAccounts, validateBusinessQboCreditCardAccount } from "./qboAccounts.js";
import { refreshOperatorRequestSummaryBestEffort } from "./operatorRequestSummaryService.js";
import { isProtectedCreditCardPaymentWorkflow } from "./protectedWorkflow.js";
import { evaluateIncomingDepositPostingGuard as defaultIncomingDepositPostingGuard } from "./incomingDepositMatchService.js";
import { detectProcessorSettlementActivity } from "./processorSettlementProfiles.js";
import {
  detectQuickBooksPaymentsProtectedWorkflow,
  hasExplicitNewTransactionChoice,
  hasAuthoritativeQuickBooksMatch,
  quickBooksPaymentsProtectedMeta,
} from "./quickBooksPaymentsProtectedWorkflow.js";
import {
  resolveManualApprovalBookkeepingMeta as resolveManualApprovalPostingMeta,
  isProtectedPostingWorkflow,
} from "./postingDecisionAuthority.js";
import { INCOMING_DEPOSIT_CATEGORIZE_AS_NEW } from "./incomingDepositResolution.js";
import {
  FINAL_CATEGORIZATION_SOURCES,
  persistAuthoritativeFinalCategorizations,
} from "./finalCategorizationPersistenceService.js";
import {
  buildSpecializedInflowDecision,
  canCompleteSettledAccountingReview,
  isSpecializedCreditCardInflow,
  CREDIT_CARD_INFLOW_TYPE_REQUIRED_MESSAGE,
  hasFinalSpecializedTypeAuthority,
  normalizeSpecializedInflowResolution,
  supersedeProvisionalClassification,
} from "./specializedTypeAuthority.js";

export class BookkeepingApprovalError extends Error {
  constructor(error, status = 400, details = {}) {
    super(error);
    this.name = "BookkeepingApprovalError";
    this.error = error;
    this.status = status;
    this.details = details;
  }
}

export async function resolveBookkeepingPostAfter({ db = defaultSupabase, businessId, graceHours = 24, nowMs = Date.now() } = {}) {
  const autoPostEnabled = await getAutoPostToQuickBooks(db, businessId);
  return {
    autoPostEnabled,
    postAfter: computePostAfterForAutoPost(autoPostEnabled, graceHours, nowMs),
  };
}

function txnIdFromItem(item = {}) {
  return item?.txnId || item?.transaction_id || item?.transactionId || item?.id || null;
}

function finalIdFromItem(item = {}) {
  return item?.newAccountId || item?.final_qbo_account_id || item?.finalAccountId || null;
}

function finalNameFromItem(item = {}) {
  return item?.newAccountName || item?.final_qbo_account_name || item?.finalAccountName || null;
}

function canonicalKeyFromItem(item = {}) {
  return item?.final_canonical_account_key || item?.canonical_account_key || item?.canonicalAccountKey || null;
}

function approvalIdempotencyKey({ businessId, approval, actorType, renewalContext = null }) {
  if (renewalContext?.key) return renewalContext.key;
  return crypto.createHash("sha256").update(JSON.stringify({
    action: "bookkeeping_approval",
    business_id: businessId,
    transaction_id: approval.transaction_id,
    resolution: approval.meta?.user_selected_resolution || "categorize_new",
    final_qbo_account_id: approval.final_qbo_account_id || null,
    actor_type: actorType,
    duplicate_risk_acknowledged: approval.duplicate_risk_acknowledged === true,
    reviewed_duplicate_candidate_id: approval.reviewed_duplicate_candidate_id || null,
    decision_version: approval.decision_version || null,
    credit_card_inflow_resolution: approval.expense_refund_confirmed === true ? null : approval.meta?.credit_card_inflow_resolution?.resolution_type || null,
    ...(approval.expense_refund_confirmed === true ? { expense_refund_confirmed: true,
      expense_refund_review_epoch: approval.expense_refund_review_epoch || null } : {}),
    ...(approval.meta?.statement_pending_confirmation_request ? {
      statement_pending_confirmation_request: approval.meta.statement_pending_confirmation_request,
      statement_pending_review_epoch: approval.meta.statement_pending_review_epoch || 0,
    } : {}),
    idempotency_context: approval.idempotency_context || null,
  })).digest("hex");
}

const UNCONFIRMED_INCOMING_DEPOSIT_META_KEYS = [
  "incoming_deposit_match_id",
  "incoming_deposit_match_status",
  "incoming_deposit_confidence_tier",
  "incoming_deposit_reason_codes",
  "incoming_deposit_confirmable",
  "incoming_deposit_confirmability_reason",
  "incoming_deposit_independent_candidate_count",
  "incoming_deposit_candidates",
  "incoming_deposit_match_check",
  "match_confirmation_required",
  "possible_qbo_match_requires_review",
  "possible_qbo_duplicate",
  "qbo_duplicate_detection_confidence",
  "qbo_duplicate_candidates",
  "qbo_duplicate_challenge_id",
  "qbo_duplicate_challenge_expires_at",
  "qbo_duplicate_review_message",
  "qbo_duplicate_review_actions",
  "post_anyway_requires_confirmation",
];

export function supersedeUnconfirmedIncomingDepositProposal(meta = {}, { actorId, actorType, source, nowIso, selectedQboAccountId = null, duplicateRiskAcknowledged = false, operatorReason = null } = {}) {
  if (hasAuthoritativeQuickBooksMatch({ meta })) return meta;
  const proposal = Object.fromEntries(
    UNCONFIRMED_INCOMING_DEPOSIT_META_KEYS
      .filter((key) => meta[key] !== undefined)
      .map((key) => [key, meta[key]])
  );
  const next = { ...meta };
  if (!Object.keys(proposal).length && meta.incoming_deposit_resolution?.candidate_disposition === "rejected_as_distinct_transaction" && meta.incoming_deposit_resolution?.duplicate_risk_acknowledged === true) {
    return meta;
  }
  for (const key of UNCONFIRMED_INCOMING_DEPOSIT_META_KEYS) delete next[key];
  delete next.post_block_reason;
  delete next.auto_post_block_reason;
  if (Object.keys(proposal).length) {
    next.abandoned_match_proposal = {
      ...proposal,
      superseded_at: nowIso,
      superseded_by: actorId || null,
      superseded_by_type: actorType || "user",
      resolution: "categorize_new",
      source: source || "books_review",
    };
  }
  next.resolution_mode = INCOMING_DEPOSIT_CATEGORIZE_AS_NEW;
  const reviewedCandidate = proposal.qbo_duplicate_candidates?.[0] || proposal.incoming_deposit_candidates?.[0] || null;
  next.incoming_deposit_resolution = {
    resolution_mode: INCOMING_DEPOSIT_CATEGORIZE_AS_NEW,
    resolution: INCOMING_DEPOSIT_CATEGORIZE_AS_NEW,
    approved_at: nowIso,
    approved_by: actorId || null,
    actor_type: actorType || "user",
    source: source || "books_review",
    decision_version: 2,
    selected_qbo_account_id: selectedQboAccountId ? String(selectedQboAccountId) : null,
    duplicate_risk_acknowledged: duplicateRiskAcknowledged === true,
    reviewed_duplicate_candidate: reviewedCandidate,
    reviewed_duplicate_candidate_id: reviewedCandidate?.qbo_txn_id || reviewedCandidate?.qbo_entity_id || null,
    candidate_disposition: reviewedCandidate ? "rejected_as_distinct_transaction" : null,
    reviewed_blocker: proposal.possible_qbo_duplicate === true ? "possible_qbo_duplicate" : null,
    operator_reason: operatorReason || null,
  };
  next.rejected_qbo_duplicate_candidates = reviewedCandidate ? [{
    qbo_txn_id: reviewedCandidate.qbo_txn_id || reviewedCandidate.qbo_entity_id || null,
    qbo_txn_type: reviewedCandidate.qbo_txn_type || reviewedCandidate.qbo_entity_type || null,
    disposition: "rejected_as_distinct_transaction",
    rejected_at: nowIso,
    rejected_by: actorId || null,
    source: source || "books_review",
    decision_version: 2,
  }] : [];
  next.duplicate_risk_acknowledged = duplicateRiskAcknowledged === true;
  return next;
}

async function persistVendorRuleLearningRetry({ db, businessId, transactionId, actorId, actorType, error }) {
  const row = {
    business_id: businessId,
    transaction_id: transactionId,
    actor_id: actorId || null,
    actor_type: actorType || "user",
    status: "pending",
    attempt_count: 0,
    last_error: String(error || "vendor_rule_learning_failed").slice(0, 1000),
    process_after: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  try {
    const { error: retryError } = await db
      .from("vendor_rule_learning_jobs")
      .upsert(row, { onConflict: "business_id,transaction_id" });
    return retryError ? { queued: false, queue_error: retryError.message } : { queued: true };
  } catch (retryError) {
    return { queued: false, queue_error: retryError?.message || "vendor_rule_learning_retry_persist_failed" };
  }
}

export function resolveManualApprovalBookkeepingMeta(meta = {}, options = {}) {
  return resolveManualApprovalPostingMeta(meta, options);
}

async function validateSelectedAccounts({ businessId, items, explicitFinalByTxn }) {
  const ids = Array.from(new Set(Object.values(explicitFinalByTxn).filter(Boolean).map(String)));
  if (!ids.length) return;
  const accounts = await fetchChartOfAccounts(businessId, { includeSubaccounts: true });
  const accountMap = new Map((accounts || []).map((account) => [String(account.id), account]));
  const invalid = ids.filter((id) => {
    const account = accountMap.get(String(id));
    return !account || account.active === false;
  });
  if (invalid.length) {
    throw new BookkeepingApprovalError("invalid_qbo_account", 400, { accounts: invalid });
  }
  for (const item of items || []) {
    const txnId = txnIdFromItem(item);
    const explicitId = finalIdFromItem(item);
    const explicitName = finalNameFromItem(item);
    const account = explicitId ? accountMap.get(String(explicitId)) : null;
    if (txnId && account && explicitName && String(account.name || "") !== String(explicitName || "")) {
      explicitFinalByTxn[txnId] = String(account.id);
    }
  }
  return accountMap;
}

export async function approveBookkeepingTransactions({
  businessId,
  items = [],
  actor = null,
  actorId = actor,
  actorType = "user",
  source = "books_review",
  reason = null,
  requireNeedsReview = false,
  verifiedDistinctPurchase = false,
  verifiedPurchaseSnapshot = null,
  allowCcPaymentRejection = true,
  extraMetaByTransactionId = {},
  existingMetaOverrideByTransactionId = {},
  db = defaultSupabase,
  validateSelectedAccountsFn = validateSelectedAccounts,
  evaluateIncomingDepositPostingGuard = defaultIncomingDepositPostingGuard,
  deferFollowUps = false,
} = {}) {
  if (!businessId) throw new BookkeepingApprovalError("missing_business_id", 400);
  if (!Array.isArray(items) || !items.length) throw new BookkeepingApprovalError("missing_items", 400);
  if (!actorId) throw new BookkeepingApprovalError("missing_approval_actor", 401);

  const approvalStartedAt = Date.now();
  const nowIso = new Date(approvalStartedAt).toISOString();
  const txnIds = items.map(txnIdFromItem).filter(Boolean);
  if (!txnIds.length) throw new BookkeepingApprovalError("missing_items", 400);

  const [postPolicy, categoryResult] = await Promise.all([
    resolveBookkeepingPostAfter({ db, businessId, graceHours: 24, nowMs: approvalStartedAt }),
    db
    .from("transaction_categorizations")
    .select("transaction_id,status,review_reopened_at,qbo_txn_id,posted_at,reconciled_at,posting_hold_batch_id,meta,suggested_qbo_account_id,suggested_qbo_account_name,suggested_canonical_account_key")
    .eq("business_id", businessId)
    .in("transaction_id", txnIds),
  ]);
  const { autoPostEnabled, postAfter } = postPolicy;
  const { data: existingMetaRows, error: catFetchErr } = categoryResult;
  if (catFetchErr) throw new BookkeepingApprovalError("categorization_fetch_failed", 500, { message: catFetchErr.message });

  let prevalidatedAccounts;
  const reopenedSplits = (existingMetaRows || []).filter(isReopenedSplitDecision);
  if (reopenedSplits.length) {
    // A stale split is not an ordinary approval with an empty parent account.
    // Require a fresh explicit choice and validate it before revoking the old decision.
    for (const row of reopenedSplits) {
      if (!finalIdFromItem(items.find(item => txnIdFromItem(item) === row.transaction_id))) {
        throw new BookkeepingApprovalError("split_requires_fresh_categorization", 409, { message: "Select a category or save a new split to restart categorization." });
      }
    }
    prevalidatedAccounts = await validateSelectedAccountsFn({ businessId, items,
      explicitFinalByTxn: Object.fromEntries(items.map(item => [txnIdFromItem(item), finalIdFromItem(item)])) });
    for (const row of reopenedSplits) {
      let reset;
      try {
        reset = await resetReopenedSplitDecision({ db, businessId, transactionId: row.transaction_id, actorId, current: row });
      } catch (error) {
        throw new BookkeepingApprovalError(error.code || "split_decision_reset_failed", error.status || 500, { message: error.message });
      }
      Object.assign(row, reset);
    }
  }

  const existingMetaMap = {};
  const statusMap = {};
  const suggestedIdMap = {};
  const suggestedNameMap = {};
  const suggestedCanonicalMap = {};
  (existingMetaRows || []).forEach((row) => {
    existingMetaMap[row.transaction_id] = Object.prototype.hasOwnProperty.call(existingMetaOverrideByTransactionId, row.transaction_id)
      ? existingMetaOverrideByTransactionId[row.transaction_id] || {}
      : row.meta || {};
    statusMap[row.transaction_id] = row.status || null;
    suggestedIdMap[row.transaction_id] = row.suggested_qbo_account_id || null;
    suggestedNameMap[row.transaction_id] = row.suggested_qbo_account_name || null;
    suggestedCanonicalMap[row.transaction_id] = row.suggested_canonical_account_key || row.meta?.canonical_account_key || null;
  });

  const renewalContexts = new Map();
  for (const item of items) {
    const txnId = txnIdFromItem(item);
    const row = (existingMetaRows || []).find(row => row.transaction_id === txnId);
    if (!row?.review_reopened_at || isStatementPendingState(row.meta?.pending_resolution_state)) continue;
    const { data, error } = await db.rpc("canonical_approval_renewal_context", {
      p_business_id: businessId, p_transaction_id: txnId, p_account_id: String(finalIdFromItem(item) || ""),
      p_actor_id: actorId, p_actor_type: actorType, p_env: qboEnvName,
    });
    if (error || !data?.key) throw new BookkeepingApprovalError(error?.message || "approval_renewal_context_unavailable", error?.code === "42501" ? 403 : 409);
    renewalContexts.set(txnId, data);
  }

  const requestedIdempotencyKeys = (items || []).map((item) => approvalIdempotencyKey({
    businessId,
    actorType,
    renewalContext: renewalContexts.get(txnIdFromItem(item)),
    approval: {
      transaction_id: txnIdFromItem(item),
      final_qbo_account_id: finalIdFromItem(item),
      duplicate_risk_acknowledged: item?.duplicate_risk_acknowledged === true,
      reviewed_duplicate_candidate_id: item?.reviewed_duplicate_candidate_id || existingMetaMap[txnIdFromItem(item)]?.qbo_duplicate_candidates?.[0]?.qbo_txn_id || null,
      decision_version: item?.duplicate_risk_acknowledged === true ? 2 : null,
      expense_refund_confirmed: item?.expense_refund_confirmed === true,
      expense_refund_review_epoch: existingMetaMap[txnIdFromItem(item)]?.posting_cancelled_at || existingMetaMap[txnIdFromItem(item)]?.expense_refund_treatment?.review_epoch || null,
      meta: { user_selected_resolution: item?.resolution || existingMetaMap[txnIdFromItem(item)]?.user_selected_resolution || "categorize_new",
        credit_card_inflow_resolution: { resolution_type: normalizeSpecializedInflowResolution(item?.credit_card_inflow_resolution || item?.inflow_type) },
        statement_pending_confirmation_request: existingMetaMap[txnIdFromItem(item)]?.statement_pending_confirmation_request,
        statement_pending_review_epoch: existingMetaMap[txnIdFromItem(item)]?.statement_pending_review_epoch || 0 },
    },
  }));
  const explicitFinalByTxn = {};
  for (const item of items) {
    const id = finalIdFromItem(item) || suggestedIdMap[txnIdFromItem(item)];
    if (id) explicitFinalByTxn[txnIdFromItem(item)] = id;
  }
  const reads = await Promise.allSettled([
    db
    .from("bookkeeping_approval_events")
    .select("idempotency_key")
    .eq("business_id", businessId)
    .in("idempotency_key", requestedIdempotencyKeys),
    db
    .from("bank_transactions")
    .select("id,updated_at,date,name,merchant_name,counterparty_name,transaction_type,check_number,merchant_entity_id,qbo_entity_type,qbo_entity_id,amount,direction,category_primary,personal_finance_category,plaid_account_id,pending,pending_resolution_state,pending_resolution_payload,pending_resolved_at,pending_resolved_by,accounting_review_required,accounting_review_reason,accounting_review_payload")
    .eq("business_id", businessId)
    .eq("is_archived", false)
    .in("id", txnIds),
    prevalidatedAccounts || validateSelectedAccountsFn({ businessId, items, explicitFinalByTxn }),
    getBookkeepingStartDate(db, businessId),
  ]);
  const readValue = index => { if (reads[index].status === "rejected") throw reads[index].reason; return reads[index].value; };
  const { data: priorApprovalEvents, error: priorApprovalError } = readValue(0);
  if (priorApprovalError) throw new BookkeepingApprovalError("approval_idempotency_check_failed", 500, { message: priorApprovalError.message });
  const priorKeys = new Set((priorApprovalEvents || []).map((row) => row.idempotency_key));
  if (requestedIdempotencyKeys.length > 0 && requestedIdempotencyKeys.every((key) => priorKeys.has(key))) {
    const { data: currentRows, error: currentRowsError } = await db
      .from("transaction_categorizations")
      .select("*")
      .eq("business_id", businessId)
      .in("transaction_id", txnIds);
    if (currentRowsError) throw new BookkeepingApprovalError("categorization_fetch_failed", 500, { message: currentRowsError.message });
    return { updated: currentRows?.length || 0, rows: currentRows || [], warnings: [], vendor_rule_results: [], idempotent: true };
  }

  const excludedIds = txnIds.filter((txnId) => statusMap[txnId] === "excluded" || existingMetaMap[txnId]?.excluded_at);
  if (excludedIds.length) {
    throw new BookkeepingApprovalError("transaction_excluded", 409, { transactions: excludedIds });
  }

  for (const item of items || []) {
    const txnId = txnIdFromItem(item);
    const requested = item?.resolution || null;
    const selected = existingMetaMap[txnId]?.user_selected_resolution || null;
    if (requested && requested !== "categorize_new") throw new BookkeepingApprovalError("resolution_payload_mismatch", 409, { transactions: [txnId] });
    if (selected && selected !== "categorize_new") throw new BookkeepingApprovalError("resolution_changed", 409, { transactions: [txnId], effective_resolution: selected });
  }

  if (requireNeedsReview) {
    const invalidStatusIds = txnIds.filter((txnId) => {
      const status = statusMap[txnId] || "needs_review";
      return !["", "needs_review", "uncategorized"].includes(String(status || "").toLowerCase());
    });
    if (invalidStatusIds.length) {
      throw new BookkeepingApprovalError("transaction_not_needs_review", 409, { transactions: invalidStatusIds });
    }
  }

  const warnings = [];

  const { data: bankTxns, error: bankErr } = readValue(1);
  if (bankErr) throw new BookkeepingApprovalError("bank_fetch_failed", 500, { message: bankErr.message });

  for (const row of bankTxns || []) Object.assign(row, statementPendingWorkflowRow(row, { forApproval: true }));
  const foundIds = new Set((bankTxns || []).map((row) => String(row.id)));
  const missingTxnIds = txnIds.filter((txnId) => !foundIds.has(String(txnId)));
  if (missingTxnIds.length) {
    throw new BookkeepingApprovalError("transaction_not_found", 404, { transactions: missingTxnIds });
  }

  const bankTxnMap = (bankTxns || []).reduce((acc, row) => {
    acc[row.id] = row;
    return acc;
  }, {});

  const plaidAccountIds = Array.from(new Set((bankTxns || []).map((row) => row.plaid_account_id).filter(Boolean)));
  const { data: sourceMappings, error: sourceMappingError } = plaidAccountIds.length
    ? await db.from("plaid_qbo_account_mappings").select("plaid_account_id,qbo_account_type").eq("business_id", businessId).in("plaid_account_id", plaidAccountIds)
    : { data: [], error: null };
  if (sourceMappingError) throw new BookkeepingApprovalError("account_mapping_fetch_failed", 500, { message: sourceMappingError.message });
  const sourceTypeByPlaidAccount = new Map((sourceMappings || []).map((row) => [String(row.plaid_account_id), String(row.qbo_account_type || "").toLowerCase().replace(/[^a-z]/g, "")]));

  const pendingIds = (bankTxns || []).filter((row) => row.pending === true).map((row) => row.id);
  if (pendingIds.length) {
    await db
      .from("transaction_categorizations")
      .update({
        status: "needs_review",
        post_after: null,
        post_error: "pending_transaction_not_postable",
        pending_blocked_at: nowIso,
        updated_at: nowIso,
      })
      .eq("business_id", businessId)
      .in("transaction_id", pendingIds);
    throw new BookkeepingApprovalError("pending_transaction_not_postable", 400, { transactions: pendingIds });
  }

  const selectedAccounts = readValue(2);
  const refundTreatments = new Map();
  items = items.map((item) => {
    const txnId = txnIdFromItem(item);
    const transaction = bankTxnMap[txnId];
    const account = selectedAccounts?.get(String(finalIdFromItem(item) || suggestedIdMap[txnId]));
    if (item.expense_refund_confirmed !== true && !isExpenseRefundSelection(transaction, account)) return item;
    try {
      if (!finalIdFromItem(item)) throw new Error("expense_refund_explicit_account_required");
      const sourceType = sourceTypeByPlaidAccount.get(String(transaction.plaid_account_id));
      const treatment = buildExpenseRefundTreatment({ businessId, transaction, account, actorId, actorType,
        confirmed: item.expense_refund_confirmed === true, sourceType, source, timestamp: nowIso });
      treatment.review_epoch = existingMetaMap[txnId]?.posting_cancelled_at || existingMetaMap[txnId]?.expense_refund_treatment?.review_epoch || null;
      if (hasAuthoritativeQuickBooksMatch({ status: statusMap[txnId], meta: existingMetaMap[txnId] })) {
        throw new Error("confirmed_match_requires_match_undo");
      }
      if (isProtectedCreditCardPaymentWorkflow({ meta: existingMetaMap[txnId] || {} })) {
        throw new Error("credit_card_payment_requires_match");
      }
      refundTreatments.set(txnId, treatment);
      return { ...item, newAccountName: account.name, learn_reusable_rule: false, only_this_transaction: true,
        ...(sourceType === "creditcard" ? { credit_card_inflow_resolution: "merchant_refund" } : {}) };
    } catch (error) {
      throw new BookkeepingApprovalError(error.code || error.message, 400, { transactions: [txnId] });
    }
  });

  // A human-selected GL plus an unambiguous rewards descriptor supplies the
  // statement-credit type; persist it through the same audited authority path
  // as an explicit type choice. Payments and ambiguous credits still need review.
  items = items.map((item) => {
    if (!["user", "admin"].includes(actorType) || !finalIdFromItem(item) ||
        normalizeSpecializedInflowResolution(item?.credit_card_inflow_resolution || item?.inflow_type)) return item;
    const txnId = txnIdFromItem(item);
    const bank = bankTxnMap[txnId];
    const meta = existingMetaMap[txnId] || {};
    if (!bank || sourceTypeByPlaidAccount.get(String(bank.plaid_account_id)) !== "creditcard" ||
        hasFinalSpecializedTypeAuthority({ meta }) || isProtectedCreditCardPaymentWorkflow({ meta }) ||
        hasAuthoritativeQuickBooksMatch({ status: statusMap[txnId], meta })) return item;
    const account = selectedAccounts?.get(String(finalIdFromItem(item)));
    const decision = deterministicStatementCreditDecision(
      { ...bank, source_qbo_account_type: sourceTypeByPlaidAccount.get(String(bank.plaid_account_id)) },
      { status: statusMap[txnId], meta },
      { accountId: account?.id, accountName: account?.name, now: nowIso },
    );
    return decision ? { ...item, credit_card_inflow_resolution: decision.resolution_type,
      learn_reusable_rule: false, only_this_transaction: true } : item;
  });

  const unresolvedCreditCardInflowIds = (bankTxns || []).filter((row) => {
    const isInflow = String(row.direction || "").toUpperCase() === "INFLOW" || Number(row.amount || 0) > 0;
    if (!isInflow || sourceTypeByPlaidAccount.get(String(row.plaid_account_id)) !== "creditcard") return false;
    if (!existingMetaMap[row.id]?.expense_refund_treatment && hasFinalSpecializedTypeAuthority({ meta: existingMetaMap[row.id] || {} })) return false;
    const item = items.find((candidate) => String(txnIdFromItem(candidate)) === String(row.id));
    return !normalizeSpecializedInflowResolution(item?.credit_card_inflow_resolution || item?.inflow_type);
  }).map((row) => row.id);
  if (unresolvedCreditCardInflowIds.length) {
    throw new BookkeepingApprovalError("credit_card_inflow_type_required", 400, {
      transactions: unresolvedCreditCardInflowIds,
      message: CREDIT_CARD_INFLOW_TYPE_REQUIRED_MESSAGE,
      action_code: "confirm_type",
    });
  }

  const accountingReviewRows = (bankTxns || []).filter((row) => row.accounting_review_required === true);
  const reviewIds = accountingReviewRows.filter((row) => {
    if (row.accounting_review_reason !== "operator_confirmed_settlement") return false;
    const isCreditCardInflow = isSpecializedCreditCardInflow(row, sourceTypeByPlaidAccount.get(String(row.plaid_account_id)));
    if (!isCreditCardInflow) return false;
    const item = items.find((candidate) => String(txnIdFromItem(candidate)) === String(row.id));
    const decision = buildSpecializedInflowDecision({
      resolution: item?.credit_card_inflow_resolution || item?.inflow_type,
      accountId: finalIdFromItem(item),
      accountName: finalNameFromItem(item),
      actor: actorId,
      source,
      decidedAt: nowIso,
      statementAuthority: row.pending_resolution_payload || null,
    });
    return !canCompleteSettledAccountingReview({ bankTransaction: row, decision });
  }).map((row) => row.id);
  if (reviewIds.length) {
    throw new BookkeepingApprovalError("credit_card_inflow_type_required", 400, {
      transactions: reviewIds,
      message: CREDIT_CARD_INFLOW_TYPE_REQUIRED_MESSAGE,
      action_code: "confirm_type",
    });
  }
  const plaidIdentityReviewByTransactionId = {};
  if (verifiedDistinctPurchase === true) {
    if (actorType !== "admin" || items.length !== 1) throw new BookkeepingApprovalError("internal_identity_review_required", 403);
    const row = bankTxns[0];
    if (row.accounting_review_required !== true || row.accounting_review_reason !== "plaid_relink_duplicate_review_required") {
      throw new BookkeepingApprovalError("identity_review_not_eligible", 409);
    }
    if (!verifiedPurchaseSnapshot || verifiedPurchaseSnapshot.transaction_id !== row.id || verifiedPurchaseSnapshot.date !== row.date ||
        Number(verifiedPurchaseSnapshot.amount) !== Number(row.amount) || verifiedPurchaseSnapshot.direction !== row.direction ||
        verifiedPurchaseSnapshot.plaid_account_id !== row.plaid_account_id) {
      throw new BookkeepingApprovalError("identity_review_row_changed", 409, { message: "The charge changed since review. Refresh it and verify the bank activity again." });
    }
    plaidIdentityReviewByTransactionId[row.id] = { verified_distinct_purchase: true, expected_updated_at: row.updated_at };
  }
  const protectedAccountingReviewIds = accountingReviewRows
    .filter((row) => row.accounting_review_reason !== "operator_confirmed_settlement" && !plaidIdentityReviewByTransactionId[row.id])
    .map((row) => row.id);
  if (protectedAccountingReviewIds.length) {
    throw new BookkeepingApprovalError("plaid_accounting_review_required", 400, {
      transactions: protectedAccountingReviewIds,
      message: "This transaction still requires accounting review before it can be approved.",
    });
  }

  const protectedQuickBooksPayments = (bankTxns || [])
    .map((row) => ({ row, detection: detectQuickBooksPaymentsProtectedWorkflow(row) }))
    .filter(({ row, detection }) => {
      if (!detection || hasAuthoritativeQuickBooksMatch({ status: statusMap[row.id], meta: existingMetaMap[row.id] }) || hasExplicitNewTransactionChoice({ status: statusMap[row.id], meta: existingMetaMap[row.id] })) return false;
      const item = items.find((candidate) => String(txnIdFromItem(candidate)) === String(row.id));
      return item?.duplicate_risk_acknowledged !== true;
    });
  if (protectedQuickBooksPayments.length) {
    for (const { row, detection } of protectedQuickBooksPayments) {
      const meta = quickBooksPaymentsProtectedMeta(existingMetaMap[row.id], detection);
      await db
        .from("transaction_categorizations")
        .update({ status: "needs_review", post_after: null, post_error: null, meta, updated_at: nowIso })
        .eq("business_id", businessId)
        .eq("transaction_id", row.id)
        .in("status", ["needs_review", "uncategorized", "approved", "auto_approved", "failed", "handled"]);
    }
    throw new BookkeepingApprovalError("quickbooks_payments_match_required", 409, {
      transactions: protectedQuickBooksPayments.map(({ row }) => row.id),
    });
  }

  const bookkeepingStartDate = readValue(3);
  const preCutoffIds = getTransactionsOutsideActiveBookkeepingScope(bankTxns || [], bookkeepingStartDate).map((row) => row.id);
  if (preCutoffIds.length) {
    throw new BookkeepingApprovalError("transaction_before_bookkeeping_start_date", 400, {
      bookkeeping_start_date: bookkeepingStartDate,
      transactions: preCutoffIds,
    });
  }

  const missingCheckFinals = [];
  const ccPairConfirmTxnIds = new Set();
  const confirmedCcPairs = new Map();

  for (const item of items || []) {
    const txnId = txnIdFromItem(item);
    if (!txnId) continue;
    const meta = existingMetaMap[txnId] || {};
    if (meta?.taxonomy_type !== "cc_payment") continue;
    const explicitFinalId = finalIdFromItem(item);
    const durableCcPayment = isProtectedCreditCardPaymentWorkflow({ meta });
    if (!durableCcPayment && explicitFinalId) {
      existingMetaMap[txnId] = {
        ...meta,
        cc_payment_rejected: true,
        cc_payment_rejected_at: nowIso,
        taxonomy_override: "not_cc_payment",
        safe_to_auto_handle: false,
        safe_to_auto_post: true,
        auto_approve_reason: "manual_user",
      };
      delete existingMetaMap[txnId].taxonomy_type;
      delete existingMetaMap[txnId].taxonomy_subtype;
      continue;
    }
    if (!meta.cc_payment_pair_id && explicitFinalId) {
      const targetValidation = await validateBusinessQboCreditCardAccount(businessId, explicitFinalId);
      if (!targetValidation?.ok) {
        if (allowCcPaymentRejection !== true) {
          throw new BookkeepingApprovalError(targetValidation?.reason || "cc_payment_target_credit_card_required", 400, {
            transactions: [txnId],
          });
        }
        existingMetaMap[txnId] = {
          ...meta,
          cc_payment_rejected: true,
          cc_payment_rejected_at: nowIso,
          taxonomy_override: "not_cc_payment",
          safe_to_auto_handle: false,
          safe_to_auto_post: true,
          auto_approve_reason: "manual_user",
        };
        delete existingMetaMap[txnId].taxonomy_type;
        delete existingMetaMap[txnId].taxonomy_subtype;
        continue;
      }
      let pair = null;
      try {
        pair = await createManualCreditCardPaymentPair({
          businessId,
          transactionId: txnId,
          targetQboAccountId: explicitFinalId,
        });
      } catch (err) {
        const code = String(err?.message || "cc_payment_target_credit_card_required");
        if (code.startsWith("cc_payment_")) {
          throw new BookkeepingApprovalError(code, 400, { transactions: [txnId] });
        }
        throw err;
      }
      existingMetaMap[txnId] = {
        ...(existingMetaMap[txnId] || {}),
        taxonomy_type: "cc_payment",
        cc_payment_pair_id: pair.id,
        cc_payment_pair_role: "checking",
        cc_payment_pair_status: pair.status,
        cc_payment_pair_confidence: pair.match_confidence,
        cc_payment_bank_qbo_account_id: pair.checking_qbo_account_id,
        cc_payment_bank_qbo_account_name: pair.checking_qbo_account_name,
        cc_payment_cc_qbo_account_id: pair.credit_card_qbo_account_id,
        cc_payment_cc_qbo_account_name: pair.credit_card_qbo_account_name,
        cc_payment_transfer_target_qbo_account_id: pair.credit_card_qbo_account_id,
        cc_payment_transfer_target_qbo_account_name: pair.credit_card_qbo_account_name,
      };
    }
    ccPairConfirmTxnIds.add(txnId);
  }

  for (const txnId of ccPairConfirmTxnIds) {
    const pair = await confirmCreditCardPaymentPairForTransaction({ db, businessId, transactionId: txnId });
    confirmedCcPairs.set(String(pair.id), pair);
    const currentMeta = existingMetaMap[txnId] || {};
    existingMetaMap[txnId] = {
      ...currentMeta,
      cc_payment_pair_id: pair.id,
      cc_payment_pair_status: "confirmed",
      cc_payment_pair_confidence: pair.match_confidence,
      cc_payment_bank_qbo_account_id: pair.checking_qbo_account_id,
      cc_payment_bank_qbo_account_name: pair.checking_qbo_account_name,
      cc_payment_cc_qbo_account_id: pair.credit_card_qbo_account_id,
      cc_payment_cc_qbo_account_name: pair.credit_card_qbo_account_name,
      cc_payment_transfer_target_qbo_account_id:
        currentMeta.cc_payment_pair_role === "credit_card" ? pair.checking_qbo_account_id : pair.credit_card_qbo_account_id,
      cc_payment_transfer_target_qbo_account_name:
        currentMeta.cc_payment_pair_role === "credit_card" ? pair.checking_qbo_account_name : pair.credit_card_qbo_account_name,
      cc_payment_pair_counterpart_amount:
        currentMeta.cc_payment_pair_role === "credit_card" ? -Math.abs(Number(pair.amount || 0)) : Math.abs(Number(pair.amount || 0)),
      cc_payment_pair_counterpart_date:
        currentMeta.cc_payment_pair_role === "credit_card" ? pair.payment_date || pair.matched_date : pair.matched_date || pair.payment_date,
      cc_payment_pair_counterpart_account_name:
        currentMeta.cc_payment_pair_role === "credit_card" ? pair.checking_qbo_account_name : pair.credit_card_qbo_account_name,
      cc_payment_pair_confirmed_at: pair.updated_at || nowIso,
      cc_payment_pair_confirmed_by: actorId,
      cc_payment_pair_confirmation_source: "books_review",
      match_type: "credit_card_payment_pair",
      safe_to_auto_handle: false,
      safe_to_auto_post: false,
    };
  }

  const approvals = (items || [])
    .map((item) => {
      const txnId = txnIdFromItem(item);
      const explicitFinalId = finalIdFromItem(item);
      const explicitFinalName = finalNameFromItem(item);
      const explicitCanonicalKey = canonicalKeyFromItem(item);
      const bankTxn = bankTxnMap[txnId] || null;
      const checkHit = isCheck(bankTxn || {});
      const mergedMeta = {
        ...(existingMetaMap[txnId] || {}),
        ...(extraMetaByTransactionId?.[txnId] || {}),
      };
      const requestedInflowResolution = normalizeSpecializedInflowResolution(item?.credit_card_inflow_resolution || item?.inflow_type);
      if (requestedInflowResolution === "match_credit_card_payment") {
        throw new BookkeepingApprovalError("credit_card_payment_requires_match", 409, {
          transactions: [txnId],
          message: "Credit-card payments must be confirmed through the protected matching workflow.",
        });
      }
      if (requestedInflowResolution === "credit_card_credit_other") {
        throw new BookkeepingApprovalError("credit_card_inflow_type_required", 400, {
          transactions: [txnId], message: CREDIT_CARD_INFLOW_TYPE_REQUIRED_MESSAGE, action_code: "confirm_type",
        });
      }
      const specializedDecision = buildSpecializedInflowDecision({
        resolution: requestedInflowResolution,
        accountId: explicitFinalId,
        accountName: explicitFinalName,
        actor: actorId,
        source,
        decidedAt: nowIso,
        statementAuthority: bankTxn?.pending_resolution_payload || null,
      });
      const refundTreatment = refundTreatments.get(txnId);
      if (mergedMeta.expense_refund_treatment) {
        mergedMeta.prior_expense_refund_treatment = mergedMeta.expense_refund_treatment;
        delete mergedMeta.expense_refund_treatment;
        if (mergedMeta.credit_card_inflow_resolution?.expense_refund_treatment) delete mergedMeta.credit_card_inflow_resolution;
      }
      if (refundTreatment) {
        mergedMeta.expense_refund_treatment = refundTreatment;
        if (specializedDecision) Object.assign(specializedDecision, {
          standalone_refund_acknowledged: true,
          expense_refund_treatment: refundTreatment,
        });
      }
      if (specializedDecision) {
        const authoritativeMeta = supersedeProvisionalClassification(mergedMeta, {
          finalType: specializedDecision.resolution_type,
          actor: actorId,
          timestamp: nowIso,
          source,
          decisionVersion: specializedDecision.decision_version,
        });
        Object.assign(mergedMeta, authoritativeMeta, {
          credit_card_inflow_resolution: specializedDecision,
          accounting_review_completed: {
            reason: bankTxn?.accounting_review_reason || null,
            completed_by: actorId,
            completed_at: nowIso,
            source,
            statement_settlement_authority: bankTxn?.pending_resolution_payload || null,
          },
        });
        delete mergedMeta.post_block_reason;
        delete mergedMeta.auto_post_block_reason;
        delete mergedMeta.protected_review_reason;
        delete mergedMeta.protected_review_required;
      }
      // A new explicit approval starts a new posting generation. Do not let
      // the cancellation marker written by a prior Undo suppress this one.
      delete mergedMeta.posting_cancelled_at;
      delete mergedMeta.post_idempotency_key;
      delete mergedMeta.qbo_request_id;
      delete mergedMeta.post_retry_count;
      delete mergedMeta.posting_started_at;
      delete mergedMeta.next_post_attempt_at;
      mergedMeta.posting_generation = crypto.randomUUID();
      mergedMeta.posting_in_progress = false;
      const isManualPayrollIncome =
        mergedMeta?.taxonomy_type === "payroll" &&
        Number(bankTxn?.amount || 0) > 0 &&
        String(bankTxn?.direction || "INFLOW").toUpperCase() === "INFLOW" &&
        Boolean(explicitFinalId);
      if (isManualPayrollIncome) {
        mergedMeta.resolved_taxonomy_type = "payroll";
        mergedMeta.taxonomy_resolved_by = "manual_income_account_selection";
        mergedMeta.taxonomy_override = "manual_income_account_selection";
        delete mergedMeta.taxonomy_type;
        delete mergedMeta.taxonomy_subtype;
        delete mergedMeta.taxonomy_confidence;
        delete mergedMeta.post_block_reason;
        delete mergedMeta.auto_post_block_reason;
      }
      const postingMeta = resolveManualApprovalBookkeepingMeta(mergedMeta, {
        explicitFinalAccountId: explicitFinalId,
        source: isManualPayrollIncome ? "manual_income_account_selection" : "manual_qbo_account_selection",
      });
      const isTransferTaxonomy = postingMeta?.taxonomy_type === "transfer_internal" || postingMeta?.taxonomy_type === "bank_transfer";
      const isCcPaymentTaxonomy = postingMeta?.taxonomy_type === "cc_payment";
      const isConfirmedCcPaymentPair =
        isCcPaymentTaxonomy &&
        postingMeta?.cc_payment_pair_id &&
        String(postingMeta?.cc_payment_pair_status || "").toLowerCase() === "confirmed";
      if (isTransferTaxonomy) {
        postingMeta.safe_to_auto_post = false;
        postingMeta.auto_approve_reason = "manual_user";
        postingMeta.post_block_reason = "transfer_posting_not_supported";
        warnings.push({ transaction_id: txnId, code: "transfer_not_scheduled" });
      } else if (isCcPaymentTaxonomy) {
        postingMeta.safe_to_auto_handle = false;
        postingMeta.safe_to_auto_post = false;
        if (isConfirmedCcPaymentPair) {
          delete postingMeta.post_block_reason;
          postingMeta.match_type = "credit_card_payment_pair";
        } else {
          postingMeta.post_block_reason = "cc_payment_mapping_not_safe";
          warnings.push({ transaction_id: txnId, code: "cc_payment_not_scheduled" });
        }
      } else {
        postingMeta.safe_to_auto_post = true;
        postingMeta.auto_approve_reason = "manual_user";
      }

      const effectiveFinalId = isConfirmedCcPaymentPair
        ? null
        : checkHit.is_check ? explicitFinalId : explicitFinalId || suggestedIdMap[txnId] || null;
      const effectiveFinalName = isConfirmedCcPaymentPair
        ? null
        : checkHit.is_check ? explicitFinalName : explicitFinalName || suggestedNameMap[txnId] || null;
      if (checkHit.is_check && !explicitFinalId) missingCheckFinals.push(txnId);

      return {
        transaction_id: txnId,
        expense_refund_confirmed: item.expense_refund_confirmed === true,
        expense_refund_review_epoch: refundTreatment?.review_epoch || null,
        status: isConfirmedCcPaymentPair ? "matched" : item?.status,
        final_qbo_account_id: effectiveFinalId,
        final_qbo_account_name: effectiveFinalName,
        final_canonical_account_key: explicitCanonicalKey || suggestedCanonicalMap[txnId] || postingMeta?.canonical_account_key || null,
        confidence: item?.confidence || null,
        reason: item?.reason || reason || null,
        learn_reusable_rule: item?.learn_reusable_rule !== false,
        only_this_transaction: item?.only_this_transaction === true || item?.learn_reusable_rule === false,
        post_after:
          isTransferTaxonomy ||
          isCcPaymentTaxonomy
            ? null
            : postAfter,
        meta: postingMeta,
        is_check: checkHit.is_check === true,
        // These command-only fields are intentionally omitted from the RPC
        // payload below. They make the persisted approval-event identity match
        // the preflight identity so a reviewed duplicate override cannot
        // collide with an older, ordinary categorization approval.
        duplicate_risk_acknowledged: item?.duplicate_risk_acknowledged === true,
        reviewed_duplicate_candidate_id:
          item?.reviewed_duplicate_candidate_id ||
          postingMeta?.incoming_deposit_resolution?.reviewed_candidate_qbo_txn_id ||
          null,
        decision_version:
          item?.duplicate_risk_acknowledged === true
            ? Number(postingMeta?.incoming_deposit_resolution?.decision_version || 2)
            : null,
        idempotency_context: item?.idempotency_context || null,
      };
    })
    .filter(Boolean);

  if (!approvals.length) throw new BookkeepingApprovalError("missing_items", 400);
  if (approvals.some((a) => !a.transaction_id)) throw new BookkeepingApprovalError("missing_transaction_id", 400, { approvals });
  if (missingCheckFinals.length) throw new BookkeepingApprovalError("missing_final_account_for_check", 400, { transactions: missingCheckFinals });
  const missingAccounts = approvals
    .filter((a) => !(a.status === "handled" && a.meta?.match_type === "credit_card_payment_pair"))
    .filter((a) => !a.final_qbo_account_id && !a.is_check)
    .map((a) => a.transaction_id);
  if (missingAccounts.length) throw new BookkeepingApprovalError("missing_account_id", 400, { transactions: missingAccounts });

  for (const approval of approvals) {
    const bankTxn = bankTxnMap[approval.transaction_id] || null;
    const amount = Number(bankTxn?.amount || 0);
    const direction = String(bankTxn?.direction || "").toUpperCase();
    const isIncomingDeposit = amount > 0 && (direction === "INFLOW" || !direction);
    const isProcessorFee = detectProcessorSettlementActivity(bankTxn || {})?.kind === "fee";
    if ((!isIncomingDeposit && !isProcessorFee) || approval.meta?.taxonomy_type === "cc_payment") continue;
    const guard = await evaluateIncomingDepositPostingGuard({
      db,
      businessId,
      bankTransactionId: approval.transaction_id,
      actor: actorId,
      actorRole: "manual_approval",
    });
    // Refund attestation establishes accounting treatment, not proof that QBO
    // does not already contain this transaction. Keep matching fail-closed.
    if (refundTreatments.has(approval.transaction_id) && !guard.allowed) {
      throw new BookkeepingApprovalError(guard.reason || "incoming_deposit_match_required", 409, {
        transactions: [approval.transaction_id],
        message: "Refund approval requires a complete QuickBooks match check with no unresolved match. The transaction remains in Needs Review.",
      });
    }
    const explicitlyCategorizedAsNew =
      String(approval.meta?.user_selected_resolution || "categorize_new") === "categorize_new" &&
      Boolean(approval.final_qbo_account_id);
    const approvalItem = items.find((item) => String(txnIdFromItem(item)) === String(approval.transaction_id));
    const duplicateRiskAcknowledged = approvalItem?.duplicate_risk_acknowledged === true;
    if (guard.allowed && explicitlyCategorizedAsNew) {
      approval.meta = supersedeUnconfirmedIncomingDepositProposal(approval.meta || {}, {
        actorId,
        actorType,
        source,
        nowIso,
        selectedQboAccountId: approval.final_qbo_account_id,
        duplicateRiskAcknowledged,
        operatorReason: approvalItem?.operator_reason || null,
      });
      continue;
    }
    if (guard.allowed) continue;
    const authoritativeMatch = guard.result?.status === "confirmed" || approval.meta?.matched_existing_qbo === true;
    const matchCheckUnavailable = String(guard.reason || "").includes("match_check_unavailable");
    if (explicitlyCategorizedAsNew && matchCheckUnavailable && duplicateRiskAcknowledged) {
      approval.meta = supersedeUnconfirmedIncomingDepositProposal(approval.meta || {}, {
        actorId,
        actorType,
        source,
        nowIso,
        selectedQboAccountId: approval.final_qbo_account_id,
        duplicateRiskAcknowledged,
        operatorReason: approvalItem?.operator_reason || null,
      });
      approval.meta.incoming_deposit_match_check_at_decision = "unavailable_acknowledged";
      warnings.push({ transaction_id: approval.transaction_id, code: "match_check_unavailable_manual_override" });
      continue;
    }
    const credibleCandidateFound = Number(guard.result?.independent_candidate_count || 0) > 0 ||
      (Array.isArray(guard.result?.candidates) && guard.result.candidates.length > 0);
    if (explicitlyCategorizedAsNew && !authoritativeMatch && (!credibleCandidateFound || duplicateRiskAcknowledged)) {
      approval.meta = supersedeUnconfirmedIncomingDepositProposal(approval.meta || {}, {
        actorId,
        actorType,
        source,
        nowIso,
        selectedQboAccountId: approval.final_qbo_account_id,
        duplicateRiskAcknowledged,
        operatorReason: approvalItem?.operator_reason || null,
      });
      warnings.push({ transaction_id: approval.transaction_id, code: "possible_qbo_match_manual_override" });
      continue;
    }
    approval.status = "needs_review";
    approval.post_after = null;
    approval.post_error = guard.reason || "incoming_deposit_match_required";
    approval.meta = {
      ...(approval.meta || {}),
      safe_to_auto_post: false,
      post_block_reason: approval.post_error,
      incoming_deposit_match_id: guard.result?.match?.id || null,
      incoming_deposit_match_status: guard.result?.status || null,
      incoming_deposit_confidence_tier: guard.result?.confidence_tier || null,
      incoming_deposit_reason_codes: guard.result?.reason_codes || [],
    };
    warnings.push({ transaction_id: approval.transaction_id, code: approval.post_error });
  }

  const payload = approvals.map((item) => {
    const bankTxn = bankTxnMap[item.transaction_id] || null;
    const checkHit = isCheck(bankTxn || {});
    const mergedMeta = { ...(item.meta || {}) };
    const renewalContext = renewalContexts.get(item.transaction_id);
    delete mergedMeta.manual_renewal_key;
    delete mergedMeta.manual_review_epoch;
    delete mergedMeta.manual_review_identity;
    if (renewalContext) {
      mergedMeta.manual_renewal_key = renewalContext.key;
      mergedMeta.manual_review_epoch = renewalContext.epoch;
      mergedMeta.manual_review_identity = renewalContext.identity;
    }
    if (checkHit.is_check) {
      mergedMeta.is_check = true;
      mergedMeta.check_confidence = checkHit.confidence;
      mergedMeta.check_reason = checkHit.reason;
      if (checkHit.check_number) mergedMeta.check_number = checkHit.check_number;
      mergedMeta.taxonomy_flags = { ...(mergedMeta.taxonomy_flags || {}), is_check: true };
    }
    const idempotencyKey = approvalIdempotencyKey({ businessId, approval: item, actorType, renewalContext });
    // Only this authenticated, account-validated manual persistence path may
    // resolve the generic classifier review. Inspect stored authority, never
    // request/override metadata or the already-normalized taxonomy projection.
    const stored = (existingMetaRows || []).find(row => row.transaction_id === item.transaction_id);
    const protection = stored?.meta || {};
    const selectedAccount = selectedAccounts?.get(String(item.final_qbo_account_id));
    if (["user", "admin"].includes(actorType) && actorId && (item.status || "approved") === "approved" &&
        bankTxn?.pending === false && Number(bankTxn.amount) < 0 && bankTxn.direction === "OUTFLOW" &&
        [true, "true"].includes(protection.protected_review_required) &&
        ["personal_or_owner_review", "business_personal_ambiguity"].includes(protection.protected_review_reason) &&
        mergedMeta.protected_review_reason === protection.protected_review_reason &&
        [true, "true"].includes(mergedMeta.protected_review_required) &&
        !protection.taxonomy_type && !protection.protected_workflow && !isProtectedPostingWorkflow(protection) &&
        !hasAuthoritativeQuickBooksMatch(stored) && !stored.qbo_txn_id && !stored.posted_at &&
        !stored.reconciled_at && !stored.posting_hold_batch_id && !protection.posting_hold && !protection.ambiguous_provider_outcome &&
        !protection.posting_in_progress && !protection.post_intent_id && !protection.active_operation_id &&
        !protection.operation_lease_owner && !protection.provider_write_started_at && !protection.qbo_write_started_at &&
        selectedAccount && selectedAccount.active !== false && String(selectedAccount.id) === String(item.final_qbo_account_id)) {
      delete mergedMeta.protected_review_required;
      delete mergedMeta.protected_review_reason;
      mergedMeta.manual_protection_resolution = {
        reason: protection.protected_review_reason, prior_required: protection.protected_review_required,
        business_id: businessId, transaction_id: item.transaction_id,
        actor_id: actorId, actor_type: actorType, selected_qbo_account_id: String(selectedAccount.id),
        resolved_at: nowIso, source, approval_idempotency_key: idempotencyKey,
      };
    }
    if (mergedMeta.expense_refund_treatment) {
      mergedMeta.expense_refund_treatment = { ...mergedMeta.expense_refund_treatment, idempotency_key: idempotencyKey };
      if (mergedMeta.credit_card_inflow_resolution?.expense_refund_treatment) {
        mergedMeta.credit_card_inflow_resolution = { ...mergedMeta.credit_card_inflow_resolution,
          expense_refund_treatment: mergedMeta.expense_refund_treatment };
      }
    }
    return {
      business_id: businessId,
      transaction_id: item.transaction_id,
      status: item.status || "approved",
      final_qbo_account_id: item.final_qbo_account_id || null,
      final_qbo_account_name: item.final_qbo_account_name || null,
      final_canonical_account_key: item.final_canonical_account_key || null,
      confidence: item.confidence || null,
      reason: item.reason || null,
      decided_by: actorType,
      decided_at: nowIso,
      updated_at: nowIso,
      post_after: item.post_after === undefined ? postAfter : item.post_after,
      post_error: item.post_error || null,
      meta: { ...(mergedMeta || {}), approval_idempotency_key: idempotencyKey,
        ...(deferFollowUps ? { approval_follow_up: {
          version: 1, approval_key: idempotencyKey, actor_id: actorId, actor_type: actorType,
          only_this_transaction: item.only_this_transaction === true || item.learn_reusable_rule === false,
        } } : {}),
      },
      approval_idempotency_key: idempotencyKey,
    };
  });

  const atomicPayload = payload.map(({ approval_idempotency_key, ...row }) => ({ ...row, approval_idempotency_key }));
  let data;
  const commitStartedAt = Date.now();
  try {
    const finalRows = atomicPayload.filter((row) => row.final_qbo_account_id && row.final_qbo_account_name);
    const workflowRows = atomicPayload.filter((row) => !row.final_qbo_account_id || !row.final_qbo_account_name);
    const finalized = finalRows.length ? await persistAuthoritativeFinalCategorizations({
        db,
        businessId,
        rows: finalRows,
        approvalSource: actorType === "admin" ? FINAL_CATEGORIZATION_SOURCES.ADMIN : FINAL_CATEGORIZATION_SOURCES.CUSTOMER,
        actorId,
        actorType,
        provenanceForRow: () => source,
        requireNeedsReview,
        plaidIdentityReviewByTransactionId,
      }) : [];
    let workflows = [];
    if (workflowRows.length) {
      const result = await db.rpc("approve_bookkeeping_transactions_atomic", {
        p_business_id: businessId,
        p_actor_id: actorId,
        p_actor_type: actorType,
        p_approvals: workflowRows,
        p_require_needs_review: requireNeedsReview === true,
      });
      if (result.error) throw result.error;
      workflows = result.data || [];
    }
    data = [...finalized, ...workflows];
  } catch (error) {
    if (Object.keys(plaidIdentityReviewByTransactionId).length && (error.code === "42501" || /^(identity_review_|internal_identity_review_required|bank_verification_attestation_required)/.test(error.message || ""))) {
      throw new BookkeepingApprovalError(error.message, error.code === "42501" ? 403 : 409, {
        message: error.message === "identity_review_posting_evidence_requires_reconciliation"
          ? "Posting or matching evidence exists for this charge or its pending candidate. Reconcile that evidence before approving."
          : "Bank identity review changed or is not eligible. Refresh this transaction before approving again.",
      });
    }
    throw new BookkeepingApprovalError("approve_failed", 500, { message: error.message });
  }

  const commitFinishedAt = Date.now();
  for (const pair of confirmedCcPairs.values()) {
    await linkCategorizationToCreditCardPair({ db, businessId, pair });
  }

  // The trigger queues these follow-ups in the same transaction as approval.
  // Do not return a successful approval if the durable enqueue failed.
  if (deferFollowUps) {
    console.info("[bookkeeping][approve] timing", JSON.stringify({
      rows: data?.length || 0, precommit_ms: commitStartedAt - approvalStartedAt,
      commit_ms: commitFinishedAt - commitStartedAt, total_ms: Date.now() - approvalStartedAt,
      follow_ups: "durable_queue",
    }));
    return { ok: true, updated: data?.length || 0, rows: data || [], warnings,
      auto_post_enabled: autoPostEnabled === true,
      vendor_rule_results: (data || []).map(row => ({ transaction_id: row.transaction_id, ok: true, queued: true })),
    };
  }

  const vendorRuleResults = [];
  for (const item of approvals) {
    try {
      const bankTxn = bankTxnMap[item.transaction_id];
      if (!bankTxn) continue;
      const taxonomyType = (existingMetaMap[item.transaction_id] || {}).taxonomy_type || null;
      const checkHit = isCheck(bankTxn || {});
      if (checkHit.is_check) {
        const learnResult = await learnVendorRuleFromTransaction({
          businessId,
          bankTxn,
          finalAccountId: item.final_qbo_account_id,
          finalAccountName: item.final_qbo_account_name,
          taxonomyType,
          options: {
            allowQboEntityFallback: true,
            learnedFrom: "check",
            actor: { id: actorId, role: actorType },
            onlyThisTransaction: item.only_this_transaction === true || item.learn_reusable_rule === false,
          },
          db,
        });
        if (learnResult?.ok === false) {
          const retry = await persistVendorRuleLearningRetry({ db, businessId, transactionId: item.transaction_id, actorId, actorType, error: learnResult.error });
          vendorRuleResults.push({ transaction_id: item.transaction_id, ...learnResult, retryable: true, ...retry });
        } else vendorRuleResults.push({ transaction_id: item.transaction_id, ...learnResult });
      } else {
        const learnResult = await learnVendorRuleFromTransaction({
          businessId,
          bankTxn,
          finalAccountId: item.final_qbo_account_id,
          finalAccountName: item.final_qbo_account_name,
          taxonomyType,
          options: {
            actor: { id: actorId, role: actorType },
            onlyThisTransaction: item.only_this_transaction === true || item.learn_reusable_rule === false,
          },
          db,
        });
        if (learnResult?.ok === false) {
          const retry = await persistVendorRuleLearningRetry({ db, businessId, transactionId: item.transaction_id, actorId, actorType, error: learnResult.error });
          vendorRuleResults.push({ transaction_id: item.transaction_id, ...learnResult, retryable: true, ...retry });
        } else vendorRuleResults.push({ transaction_id: item.transaction_id, ...learnResult });
      }
    } catch (e) {
      const retry = await persistVendorRuleLearningRetry({ db, businessId, transactionId: item.transaction_id, actorId, actorType, error: e?.message || e });
      vendorRuleResults.push({
        transaction_id: item.transaction_id,
        ok: false,
        error: e?.message || "vendor_rule_learning_failed",
        approval_succeeded: true,
        retryable: true,
        ...retry,
      });
      if (process.env.NODE_ENV !== "production") {
        console.warn("[bookkeeping][approve] vendor rule learning queued for retry", e?.message || e);
      }
    }
  }

  await refreshOperatorRequestSummaryBestEffort({
    businessId,
    db,
    reason: "human_approval",
  });

  return { ok: true, updated: data?.length || 0, rows: data || [], warnings, auto_post_enabled: autoPostEnabled === true, vendor_rule_results: vendorRuleResults };
}
