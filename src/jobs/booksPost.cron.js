import { reviewedCandidateIdentity, isSupportedDuplicateReviewCandidate } from "../services/bookkeeping/duplicateReviewEvidence.js";
import { qboPurchaseDirectionMatches } from "../services/bookkeeping/qboPurchaseDirection.js";
import { statementPendingWorkflowRow } from "../services/bookkeeping/statementPendingAuthority.js";
import { continueAutoPostAdmissions } from "../services/bookkeeping/autoPostAdmission.js";
import { canonicalPostingEligibility, assertCompiledPostingShape } from "../services/bookkeeping/canonicalPostingEligibility.js";
import { booksPostingStartupDecision } from "./backgroundWorkerStartup.js";
import { guardQboWrites, assertPostingExecutionIntegrity, checkInitialPostingExecution, postingLockContext, postingAttemptEvidence } from "../services/bookkeeping/postingExecutionIntegrity.js";
/* global process */
import crypto from "crypto";
import { createAdaptivePollLoop } from "./adaptiveWorkerPolling.js";
import { supabase } from "../services/supabaseAdmin.js";
import { getQBOClient } from "../utils/qboClient.js";
import { qboEnvName } from "../utils/qboEnv.js";
import { log } from "../utils/reviews/logger.js";
import { isCheck } from "../services/bookkeeping/checkDetector.js";
import { getQboAccountForPlaidAccount } from "../services/bookkeeping/accountMapping.js";
import { resolvePayee } from "../services/bookkeeping/payeeResolver.js";
import { ensureQboVendorForTransaction } from "../services/bookkeeping/qboVendorCreationService.js";
import { plaidEnvName } from "../services/plaid/plaidClient.js";
import { triggerContractorCfoInsightsBestEffort } from "../services/insights/contractorCfoTriggerService.js";
import { emitTaxDataChanged, TAX_CHANGE_TYPES } from "../services/tax/taxChangeEvents.js";
import { getBookkeepingStartDate, isTransactionInActiveBookkeepingScope } from "../services/bookkeeping/bookkeepingScope.js";
import {
  classifyAutoPostOperationalScope,
  getAutoPostPolicy,
  getAutoPostToQuickBooks,
  processPendingMerchantBacklogApprovalOperations,
} from "../services/bookkeeping/autoPostControl.js";
import { createCachedLiveDuplicatePreflight } from "../services/bookkeeping/qboDuplicatePreflightService.js";
import {
  addCalendarDays,
  getAccountingDateFromBankTransaction,
  getOptionalAccountingDateFromBankTransaction,
} from "../services/bookkeeping/accountingDatePolicy.js";
import { consumeQuickBooksRefreshMarker, getLatestQuickBooksTokenRow } from "../services/quickbooksTokenService.js";
import { canonicalizeVendorDisplayName, classifyQboVendorProviderError, getVendorPostingRequirement } from "../services/bookkeeping/canonicalVendorService.js";
import {
  claimCreditCardPaymentPairPosting,
  findExistingCreditCardPaymentPairForTransaction,
  markCreditCardPaymentPairFailed,
  markCreditCardPaymentPairPosted,
} from "../services/bookkeeping/creditCardPaymentPairService.js";
import { evaluateIncomingDepositPostingGuard } from "../services/bookkeeping/incomingDepositMatchService.js";
import { postingFailureStatus } from "../services/bookkeeping/bookkeepingLifecycleState.js";
import { assertTransactionNotExcluded } from "../services/bookkeeping/transactionExclusionService.js";
import { detectProcessorSettlementActivity } from "../services/bookkeeping/processorSettlementProfiles.js";
import {
  detectQuickBooksPaymentsProtectedWorkflow,
  hasExplicitNewTransactionChoice,
  hasAuthoritativeQuickBooksMatch,
  quickBooksPaymentsProtectedMeta,
} from "../services/bookkeeping/quickBooksPaymentsProtectedWorkflow.js";
import { decideManualPostingGate, hasAuthorizedMonthlyReviewApproval } from "../services/bookkeeping/manualPostingAuthority.js";
import { hashManualPostOverrideContext } from "../services/bookkeeping/manualPostOverrideToken.js";
import { createPostingError, normalizePostingError } from "../services/bookkeeping/postingErrorNormalizer.js";
import { compileCanonicalCreditCardChargePosting } from "../services/bookkeeping/canonicalPostingCompiler.js";
import { classifyPostingFailure } from "../services/bookkeeping/postingFailureClassification.js";
import { hasFinalCategorizeAsNewResolution } from "../services/bookkeeping/incomingDepositResolution.js";
import { applySpecializedTypeAuthority } from "../services/bookkeeping/specializedTypeAuthority.js";
import {
  buildLoanPaymentPurchasePayload,
  fetchConfirmedLoanPaymentSplit,
  markLoanPaymentSplitPosted,
  splitRowToExecutableSplit,
} from "../services/bookkeeping/loanPaymentWorkflow.js";
import {
  buildSplitTransactionQboPayload,
  fetchConfirmedSplitTransaction,
  hasConfirmedSplitTransactionMeta,
  markSplitTransactionPosted,
  splitTransactionRowToExecutableSplit,
} from "../services/bookkeeping/splitTransactionWorkflow.js";
import {
  applyManualAccountAuthorityToPostingItem,
  clearResolvedPostingTaxonomyMeta,
  taxonomyRequiresBookkeepingPostingReview,
} from "../services/bookkeeping/postingDecisionAuthority.js";
import { compileCanonicalDepositPosting } from "../services/bookkeeping/canonicalPostingCompiler.js";
import { buildCreditCardCreditPayload } from "../services/bookkeeping/creditCardMerchantRefundPayload.js";
import { businessHasPaidEntitlement, filterEntitledBusinessIds } from "../services/billing/entitledBusinesses.js";
import { processVendorRuleLearningRetryJobs } from "../services/bookkeeping/vendorRuleLearningRetryService.js";
import { isAdvisoryDuplicateSimilarity } from "../services/bookkeeping/qboDuplicateSimilarityPolicy.js";

const POLL_MINUTES = Number(process.env.BOOKS_POST_CRON_MINUTES || 10);
const MERCHANT_APPROVAL_QUEUE_SECONDS = Number(process.env.BOOKS_MERCHANT_APPROVAL_QUEUE_SECONDS || 1);
const MAX_RETRIES = Number(process.env.BOOKS_POST_MAX_RETRIES || 5);
const DUE_QUERY_PAGE_SIZE = Number(process.env.BOOKS_POST_DUE_QUERY_PAGE_SIZE || 250);
const MAX_DUE_ROWS_PER_SWEEP = Number(process.env.BOOKS_POST_MAX_DUE_ROWS_PER_SWEEP || 1000);
const BANK_PRELOAD_CHUNK_SIZE = Number(process.env.BOOKS_POST_PRELOAD_CHUNK_SIZE || 50);
const BANK_PRELOAD_CHUNK_CONCURRENCY = Number(process.env.BOOKS_POST_PRELOAD_CHUNK_CONCURRENCY || 2);
const BANK_PRELOAD_RETRIES = Number(process.env.BOOKS_POST_PRELOAD_RETRIES || 2);
const POSTING_BATCH_SIZE = Number(process.env.BOOKS_POST_BATCH_SIZE || 25);
const SYSTEMIC_FAILURE_THRESHOLD = Number(process.env.BOOKS_POST_SYSTEMIC_FAILURE_THRESHOLD || 5);
const BACKOFF_SCHEDULE_MS = [5 * 60 * 1000, 15 * 60 * 1000, 60 * 60 * 1000, 6 * 60 * 60 * 1000, 24 * 60 * 60 * 1000];
const BIZZI_POSTED_LABEL = "Posted by Bizzi";
const QBO_RECOVERY_REF_LENGTH = 10;

let postAttemptsTableAvailable = true;
let booksPostSweepRunning = false;
let merchantApprovalQueueRunning = false;
let merchantApprovalWakeupRunning = false;
let merchantApprovalQueueWakeupQueued = false;
let vendorRuleLearningQueueRunning = false;
const pendingMerchantApprovalWakeups = new Map();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function serviceIdentity() {
  return `${process.env.RAILWAY_SERVICE_NAME || process.env.HOSTNAME || "books-post"}:${process.pid || "worker"}`;
}

function logMerchantApprovalTimeline(stage, details = {}) {
  const acceptedAt = Date.parse(details.accepted_at || details.requested_at || "");
  const elapsedMs = Number.isFinite(acceptedAt) ? Date.now() - acceptedAt : null;
  log.info("[merchant-approval-timeline]", {
    stage,
    operation_id: details.operation_id || null,
    business_id: details.business_id || null,
    transaction_ids: Array.isArray(details.transaction_ids) ? details.transaction_ids : [],
    transaction_count: Array.isArray(details.transaction_ids) ? details.transaction_ids.length : Number(details.transaction_count || 0),
    elapsed_ms: elapsedMs,
    worker: serviceIdentity(),
    deployment_sha: process.env.RAILWAY_GIT_COMMIT_SHA || process.env.GIT_SHA || null,
    lease_owner: details.lease_owner || null,
    attempt_count: details.attempt_count ?? null,
    reason: details.reason || null,
  });
}

function buildPostIdempotencyKey({ businessId, transactionId, plaidTransactionId, amount, date }) {
  const stableTxn = plaidTransactionId || transactionId || "";
  // Deliberately exclude the GL account. A source bank transaction should map to
  // one QBO transaction; later GL changes update that QBO transaction, not create
  // a second one with the same dollar amount.
  const input = `${businessId || ""}|${stableTxn}|${amount || ""}|${date || ""}`;
  return crypto.createHash("sha256").update(input).digest("hex");
}

function buildQboRequestId({ businessId, transactionId, idempotencyKey }) {
  const hash = crypto
    .createHash("sha256")
    .update(`${businessId || ""}|${transactionId || ""}|${idempotencyKey || ""}|qbo-post-v1`)
    .digest("hex")
    .slice(0, 40);
  return `bizzi_${hash}`;
}

function buildQboRecoveryRef(requestId = "") {
  return crypto
    .createHash("sha256")
    .update(`qbo-visible-ref-v1|${requestId || ""}`)
    .digest("hex")
    .slice(0, QBO_RECOVERY_REF_LENGTH)
    .toUpperCase();
}

function buildQboPostMarker(requestId = "") {
  const ref = buildQboRecoveryRef(requestId);
  const markers = [];
  if (ref) markers.push(`${BIZZI_POSTED_LABEL} · Ref ${ref}`);
  return markers.join(" | ") || null;
}

function cleanBankMemoName(value = "") {
  return String(value || "")
    .replace(/^(POS|DEBIT|CREDIT|ACH|ACH DEBIT|ACH CREDIT|SQ \*|VENMO PAYMENT|PP\*|PURCHASE)\s+/i, "")
    .replace(/\d{4,}/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function cleanDisplayName(value = "") {
  const trimmed = String(value || "").replace(/\s+/g, " ").trim();
  if (!trimmed) return "";
  return canonicalizeVendorDisplayName(trimmed) || trimmed;
}

function buildQboDisplayName(bankTxn = {}, fallback = "Bank transaction") {
  const candidates = [
    bankTxn.qbo_vendor_display_name,
    bankTxn.qbo_display_name,
    bankTxn.posting_display_name,
    bankTxn.canonical_vendor_display_name,
    bankTxn.resolved_payee_name,
    bankTxn.counterparty_name,
    bankTxn.merchant_name,
    cleanBankMemoName(bankTxn.name),
  ];
  for (const candidate of candidates) {
    const cleaned = cleanDisplayName(candidate);
    if (cleaned) return cleaned;
  }
  return fallback;
}

function buildQboPostText(bankTxn = {}, fallback = "Bank transaction", requestId = "") {
  const desc = buildQboDisplayName(bankTxn, fallback);
  const marker = buildQboPostMarker(requestId);
  return {
    desc,
    note: marker || BIZZI_POSTED_LABEL,
    lineDescription: `${desc} · ${BIZZI_POSTED_LABEL}`,
  };
}

function computeBackoffMs(nextRetries) {
  if (!Number.isFinite(nextRetries) || nextRetries <= 0) return BACKOFF_SCHEDULE_MS[0];
  if (nextRetries - 1 >= BACKOFF_SCHEDULE_MS.length) return BACKOFF_SCHEDULE_MS[BACKOFF_SCHEDULE_MS.length - 1];
  return BACKOFF_SCHEDULE_MS[nextRetries - 1];
}

function getNowIso() {
  return new Date().toISOString();
}

function createPostingTiming() {
  return {
    started_at: Date.now(),
    timings: {},
    context: {
      duplicate_preflight_ran: false,
      vendor_validation_mode: null,
      oauth_refresh_observed: false,
      failure_code: null,
    },
  };
}

async function timePostingStage(timing, key, fn) {
  const start = Date.now();
  try {
    return await fn();
  } finally {
    if (timing?.timings && key) {
      timing.timings[key] = (timing.timings[key] || 0) + (Date.now() - start);
    }
  }
}

function summarizePostingTiming(timing, extra = {}) {
  if (!timing) return null;
  return {
    ...timing.timings,
    total_ms: Date.now() - timing.started_at,
    ...timing.context,
    ...extra,
  };
}

function logPostingTiming({ businessId, transactionId, qboTxnType, manual, timing, status = "completed", failureCode = null }) {
  const summary = summarizePostingTiming(timing, { failure_code: failureCode || timing?.context?.failure_code || null });
  if (!summary) return;
  console.info("[books-post] posting timing", {
    businessId,
    transactionId,
    qboTxnType: qboTxnType || null,
    manual: manual === true,
    status,
    ...summary,
  });
}

function isMissingRelationError(err) {
  const message = String(err?.message || err || "").toLowerCase();
  return message.includes("does not exist") || message.includes("relation") || err?.code === "42P01";
}

function summarizePayload(item, bankTxn, mapping) {
  return {
    categorization_status: item?.status || null,
    final_qbo_account_id: item?.final_qbo_account_id || null,
    final_qbo_account_name: item?.final_qbo_account_name || null,
    plaid_account_id: bankTxn?.plaid_account_id || null,
    plaid_env: bankTxn?.plaid_env || plaidEnvName || null,
    plaid_transaction_id: bankTxn?.plaid_transaction_id || null,
    mapped_qbo_account_id: mapping?.qbo_account_id || null,
    mapped_qbo_account_type: mapping?.qbo_account_type || null,
    amount: bankTxn?.amount ?? null,
    date: bankTxn?.date || null,
  };
}

function summarizeResponse(result) {
  if (!result) return null;
  return {
    qbo_txn_id: result?.id || null,
    qbo_txn_type: result?.type || null,
  };
}

function normalizeMatchText(value = "") {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function qboDateWindow(dateValue) {
  const start = addCalendarDays(dateValue, -1);
  const end = addCalendarDays(dateValue, 1);
  if (!start || !end) throw new Error("missing_plaid_posted_date");
  return { start, end };
}

function cents(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(Math.abs(n) * 100) : null;
}

function collectQboText(entity = {}) {
  const out = [
    entity.Id,
    entity.DocNumber,
    entity.PrivateNote,
    entity.MemoRef?.value,
    entity.EntityRef?.name,
    entity.PayeeEntityRef?.name,
    entity.VendorRef?.name,
    entity.CustomerRef?.name,
  ];
  for (const line of entity.Line || []) {
    out.push(line?.Description);
    out.push(line?.DepositLineDetail?.Entity?.name);
    out.push(line?.DepositLineDetail?.Entity?.EntityRef?.name);
    out.push(line?.AccountBasedExpenseLineDetail?.CustomerRef?.name);
  }
  return normalizeMatchText(out.filter(Boolean).join(" "));
}

function collectQboPayeeText(entity = {}) {
  const values = [
    entity.EntityRef?.name,
    entity.PayeeEntityRef?.name,
    entity.VendorRef?.name,
    entity.CustomerRef?.name,
  ];
  for (const line of entity.Line || []) {
    values.push(line?.DepositLineDetail?.Entity?.name);
    values.push(line?.DepositLineDetail?.Entity?.EntityRef?.name);
    values.push(line?.AccountBasedExpenseLineDetail?.CustomerRef?.name);
  }
  return normalizeMatchText(values.filter(Boolean).join(" "));
}

function getQboTxnId(entity = {}) {
  return entity.Id || entity.id || null;
}

function getQboTxnDate(entity = {}) {
  return entity.TxnDate || entity.txnDate || null;
}

function isNearQboTxnDate(qboDate, bankDate) {
  if (!qboDate || !bankDate) return false;
  const qbo = new Date(`${qboDate}T00:00:00Z`);
  const bank = new Date(`${bankDate}T00:00:00Z`);
  if (!Number.isFinite(qbo.getTime()) || !Number.isFinite(bank.getTime())) return false;
  const days = Math.abs(qbo.getTime() - bank.getTime()) / (24 * 60 * 60 * 1000);
  return days <= 1;
}

function getQboTxnAmount(entity = {}) {
  if (entity.TotalAmt != null) return entity.TotalAmt;
  if (entity.Amount != null) return entity.Amount;
  if (Array.isArray(entity.Line)) {
    return entity.Line.reduce((sum, line) => sum + (Number(line?.Amount) || 0), 0);
  }
  return null;
}

function qboCreateCandidates(qbo, directMethod, nestedKeys = []) {
  const candidates = [];
  if (typeof qbo?.[directMethod] === "function") {
    candidates.push({ fn: qbo[directMethod], context: qbo });
  }
  for (const key of nestedKeys) {
    if (typeof qbo?.[key]?.create === "function") {
      candidates.push({ fn: qbo[key].create, context: qbo[key] });
    }
  }
  return candidates;
}

async function createQboPurchase(qbo, payload) {
  const candidates = qboCreateCandidates(qbo, "createPurchase", ["purchase"]);
  if (!candidates.length) {
    throw new Error("purchase_post_not_supported");
  }
  const { fn, context } = candidates[0];
  const entityType = payload?.PaymentType === "CreditCard" && payload?.Credit === true
    ? "CreditCardCredit"
    : "Purchase";
  return new Promise((resolve, reject) => {
    fn.call(context, payload, (err, resp) => {
      if (err) return reject(createPostingError(err, {
        stage: "qbo_create",
        entityType,
        referenceId: payload?.requestId || null,
        qboWriteStarted: err?.qbo_write_may_have_occurred !== false,
        internalCode: err?.qbo_write_may_have_occurred === false ? err.code : undefined,
      }));
      return resolve({ id: resp?.Id || null, type: resp?.TxnType || entityType, syncToken: resp?.SyncToken || null, raw: resp || null });
    });
  });
}

async function createQboDeposit(qbo, payload) {
  const candidates = qboCreateCandidates(qbo, "createDeposit", ["deposit"]);
  if (!candidates.length) {
    throw new Error("deposit_post_not_supported");
  }
  const { fn, context } = candidates[0];
  return new Promise((resolve, reject) => {
    fn.call(context, payload, (err, resp) => {
      if (err) return reject(createPostingError(err, {
        stage: "qbo_create",
        entityType: "Deposit",
        referenceId: payload?.requestId || null,
        qboWriteStarted: err?.qbo_write_may_have_occurred !== false,
        internalCode: err?.qbo_write_may_have_occurred === false ? err.code : undefined,
      }));
      return resolve({ id: resp?.Id || null, type: resp?.TxnType || "Deposit", syncToken: resp?.SyncToken || null, raw: resp || null });
    });
  });
}

async function createQboTransfer(qbo, payload) {
  const candidates = qboCreateCandidates(qbo, "createTransfer", ["transfer"]);
  if (!candidates.length) {
    throw new Error("transfer_post_not_supported");
  }
  const { fn, context } = candidates[0];
  return new Promise((resolve, reject) => {
    fn.call(context, payload, (err, resp) => {
      if (err) return reject(createPostingError(err, {
        stage: "qbo_create",
        entityType: "Transfer",
        referenceId: payload?.requestId || null,
        qboWriteStarted: err?.qbo_write_may_have_occurred !== false,
        internalCode: err?.qbo_write_may_have_occurred === false ? err.code : undefined,
      }));
      return resolve({ id: resp?.Id || null, type: resp?.TxnType || "Transfer", syncToken: resp?.SyncToken || null, raw: resp || null });
    });
  });
}

function getQboPostingAccountId(entity = {}, qboTxnType) {
  if (["Purchase", "CreditCardCharge", "CreditCardCredit"].includes(qboTxnType)) return entity.AccountRef?.value || null;
  if (qboTxnType === "Deposit") return entity.DepositToAccountRef?.value || null;
  if (qboTxnType === "Payment" || qboTxnType === "SalesReceipt") return entity.DepositToAccountRef?.value || entity.AccountRef?.value || null;
  if (qboTxnType === "JournalEntry") {
    const bankLine = (entity.Line || []).find((line) => line?.JournalEntryLineDetail?.AccountRef?.value);
    return bankLine?.JournalEntryLineDetail?.AccountRef?.value || null;
  }
  if (qboTxnType === "CreditCardPayment") {
    return (
      entity.CreditCardAccountRef?.value ||
      entity.BankAccountRef?.value ||
      entity.FromAccountRef?.value ||
      entity.ToAccountRef?.value ||
      null
    );
  }
  if (qboTxnType === "Transfer") return entity.FromAccountRef?.value || entity.ToAccountRef?.value || null;
  return null;
}

function buildQboFindCriteria(bankTxn = {}) {
  const accountingDate = getAccountingDateFromBankTransaction(bankTxn);
  const { start, end } = qboDateWindow(accountingDate);
  return [
    { field: "TxnDate", operator: ">=", value: start },
    { field: "TxnDate", operator: "<=", value: end },
    { field: "limit", value: 50 },
  ];
}

function qboFindMethodName(qboTxnType) {
  return {
    Purchase: "findPurchases",
    Deposit: "findDeposits",
    Payment: "findPayments",
    SalesReceipt: "findSalesReceipts",
    JournalEntry: "findJournalEntries",
    CreditCardCharge: "findPurchases",
    CreditCardCredit: "findPurchases",
    CreditCardPayment: "findTransfers",
    Transfer: "findTransfers",
  }[qboTxnType] || null;
}

function qboNestedFindKeys(qboTxnType) {
  return {
    CreditCardCharge: ["creditcardcharge", "creditCardCharge"],
    CreditCardCredit: ["purchase"],
    CreditCardPayment: ["creditcardpayment", "creditCardPayment"],
    Transfer: ["transfer"],
    Payment: ["payment"],
    SalesReceipt: ["salesreceipt", "salesReceipt"],
    JournalEntry: ["journalentry", "journalEntry"],
  }[qboTxnType] || [];
}

function unwrapFindResponse(resp, qboTxnType) {
  if (!resp || typeof resp !== "object") return [];
  const query = resp.QueryResponse || resp;
  const direct = query[qboTxnType] || query[qboTxnType.charAt(0).toLowerCase() + qboTxnType.slice(1)];
  if (Array.isArray(direct)) return direct;
  if (direct) return [direct];
  const values = Object.values(query).filter(Array.isArray);
  return values.flat();
}

async function findQboTransactions(qbo, qboTxnType, bankTxn, telemetry = {}) {
  const criteria = buildQboFindCriteria(bankTxn);
  const directName = qboFindMethodName(qboTxnType);
  const direct = directName && typeof qbo?.[directName] === "function" ? qbo[directName].bind(qbo) : null;
  const nested = qboNestedFindKeys(qboTxnType)
    .map((key) => (typeof qbo?.[key]?.find === "function" ? qbo[key].find.bind(qbo[key]) : null))
    .filter(Boolean);
  // The direct and nested functions are alternate adapters for the same QBO
  // query. Calling both after a timeout doubled the wait without adding a new
  // source of truth. Select one adapter and keep retry policy at one layer.
  const fn = direct || nested[0] || null;
  if (!fn) throw new Error(`qbo_find_not_supported_${qboTxnType}`);
  const startedAt = Date.now();
  const timeoutMs = 15_000;
  let timeoutId = null;
  try {
    const resp = await Promise.race([
      new Promise((resolve, reject) => fn(criteria, (err, data) => (err ? reject(err) : resolve(data)))),
      new Promise((_, reject) => {
        timeoutId = setTimeout(() => {
          const err = new Error("qbo_duplicate_query_timeout");
          err.code = "QBO_DUPLICATE_QUERY_TIMEOUT";
          reject(err);
        }, timeoutMs);
      }),
    ]);
    console.info("[books-post] qbo request timing", {
      operationId: telemetry.operationId || null,
      childOperationId: telemetry.childOperationId || null,
      transactionId: telemetry.transactionId || null,
      queryType: qboTxnType,
      attempt: 1,
      startedAt: new Date(startedAt).toISOString(),
      elapsedMs: Date.now() - startedAt,
      status: "succeeded",
      retried: false,
      qboRequestId: telemetry.qboRequestId || null,
    });
    return unwrapFindResponse(resp, qboTxnType);
  } catch (err) {
    console.warn("[books-post] qbo request timing", {
      operationId: telemetry.operationId || null,
      childOperationId: telemetry.childOperationId || null,
      transactionId: telemetry.transactionId || null,
      queryType: qboTxnType,
      attempt: 1,
      startedAt: new Date(startedAt).toISOString(),
      elapsedMs: Date.now() - startedAt,
      status: err?.code || "failed",
      retried: false,
      qboRequestId: telemetry.qboRequestId || null,
    });
    throw err;
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

function classifyDuplicateSearchError(err) {
  const text = String(err?.message || err || "").toLowerCase();
  if (/401|authentication|oauth|token|unauthorized/.test(text)) return "unavailable_auth";
  if (/429|rate.?limit|throttl/.test(text)) return "unavailable_rate_limit";
  if (/5\d\d|timeout|econn|network|provider|quickbooks/.test(text)) return "unavailable_provider";
  return "unavailable_internal";
}

async function runStructuredManualDuplicateCheck({ qbo, qboTxnType, bankTxn, mapping, requestId, telemetry = {} }) {
  const entityTypes = qboTxnType === "Deposit"
    ? ["Deposit", "Payment", "SalesReceipt", "JournalEntry", "Transfer"]
    : [qboTxnType];
  const searches = [];
  const candidates = [];
  for (const entityType of entityTypes) {
    try {
      const rows = await findQboTransactions(qbo, entityType, bankTxn, telemetry);
      searches.push({ entity_type: entityType, status: "succeeded", candidate_count: rows.length });
      candidates.push(...rows.map((raw) => ({ raw, entityType })));
    } catch (err) {
      searches.push({
        entity_type: entityType,
        status: "failed",
        error_category: classifyDuplicateSearchError(err),
        error_code: String(err?.code || err?.Fault?.Error?.[0]?.code || "query_failed"),
      });
    }
  }
  const scored = candidates.flatMap(({ raw, entityType }) => {
    const result = classifyPreExistingQboMatch({ qboCandidates: [raw], bankTxn, mapping, qboTxnType: entityType, requestId });
    return result.candidates;
  });
  const failed = searches.filter((row) => row.status === "failed");
  const succeeded = searches.filter((row) => row.status === "succeeded");
  if (scored.some((row) => row.deterministic || row.payee_matches)) {
    return { status: "completed_match_found", searches, candidates: scored };
  }
  if (scored.length) return { status: "completed_possible_match", searches, candidates: scored };
  if (!failed.length) return { status: "completed_no_match", searches, candidates: [] };
  if (succeeded.length) return { status: "partially_completed_no_match", searches, candidates: [] };
  return { status: failed[0].error_category || "unavailable_internal", searches, candidates: [] };
}

function scoreQboCandidate({ entity, bankTxn, mapping, qboTxnType, requestId }) {
  const qboId = getQboTxnId(entity);
  const text = collectQboText(entity);
  const marker = normalizeMatchText(buildQboPostMarker(requestId));
  const requestText = normalizeMatchText(requestId);
  const mappedAccountId = String(mapping?.qbo_account_id || "");
  const entityAccountIds = qboTxnType === "JournalEntry"
    ? (entity.Line || []).map((line) => line?.JournalEntryLineDetail?.AccountRef?.value).filter(Boolean).map(String)
    : qboTxnType === "Transfer"
      ? [entity.FromAccountRef?.value, entity.ToAccountRef?.value].filter(Boolean).map(String)
      : [getQboPostingAccountId(entity, qboTxnType)].filter(Boolean).map(String);
  const accountMatches = Boolean(mappedAccountId && entityAccountIds.includes(mappedAccountId));
  const destinationRefs = (entity.Line || []).map((line) =>
    line?.DepositLineDetail?.AccountRef ||
    line?.AccountBasedExpenseLineDetail?.AccountRef ||
    line?.SalesItemLineDetail?.ItemRef ||
    line?.JournalEntryLineDetail?.AccountRef ||
    null
  ).filter((ref) => ref?.value && String(ref.value) !== mappedAccountId);
  const candidateDestination = destinationRefs[0] || null;
  const dateMatches = isNearQboTxnDate(getQboTxnDate(entity), getOptionalAccountingDateFromBankTransaction(bankTxn));
  // A balanced journal entry's total line amount is normally twice the bank
  // amount. Compare the mapped bank-account line instead of summing both legs.
  const candidateAmount = qboTxnType === "JournalEntry"
    ? (entity.Line || [])
      .filter((line) => String(line?.JournalEntryLineDetail?.AccountRef?.value || "") === mappedAccountId)
      .reduce((sum, line) => sum + Math.abs(Number(line?.Amount || 0)), 0)
    : getQboTxnAmount(entity);
  const amountMatches = cents(candidateAmount) === cents(bankTxn?.amount);
  // Equal absolute amounts in opposite economic directions are not duplicates.
  // In particular, an earlier card charge must not block a later refund.
  const directionMatches = ["Purchase", "CreditCardCharge", "CreditCardCredit", "Expense", "Check"].includes(qboTxnType)
    ? qboPurchaseDirectionMatches(entity, bankTxn)
    : true;
  const sourcePayeeText = normalizeMatchText(bankTxn?.qbo_entity_id ? bankTxn?.counterparty_name || bankTxn?.merchant_name || bankTxn?.name : bankTxn?.merchant_name || bankTxn?.counterparty_name || bankTxn?.name);
  const candidatePayeeText = collectQboPayeeText(entity);
  const candidateIdentityText = candidatePayeeText || text;
  const payeeMatches = Boolean(sourcePayeeText && candidatePayeeText && candidatePayeeText.includes(sourcePayeeText));
  const payeeConflicts = Boolean(sourcePayeeText && candidateIdentityText && !candidateIdentityText.includes(sourcePayeeText));
  const deterministic = Boolean((requestText && text.includes(requestText)) || (marker && text.includes(marker)));
  return {
    qbo_txn_id: qboId,
    qbo_txn_type: qboTxnType,
    txn_date: getQboTxnDate(entity),
    amount: candidateAmount,
    account_matches: accountMatches,
    date_matches: dateMatches,
    amount_matches: amountMatches,
    direction_matches: directionMatches,
    payee_matches: payeeMatches,
    payee_conflicts: payeeConflicts,
    payee_or_memo: candidatePayeeText || text || null,
    source_qbo_account_id: mappedAccountId || null,
    source_qbo_account_name: mapping?.qbo_account_name || null,
    destination_qbo_account_id: candidateDestination?.value || mapping?.destination_qbo_account_id || null,
    destination_qbo_account_name: candidateDestination?.name || mapping?.destination_qbo_account_name || null,
    deterministic,
    text,
    raw: entity,
  };
}

function classifyPreExistingQboMatch({ qboCandidates = [], bankTxn, mapping, qboTxnType, requestId }) {
  const scored = qboCandidates
    .map((entity) => scoreQboCandidate({ entity, bankTxn, mapping, qboTxnType, requestId }))
    .filter((c) => c.qbo_txn_id && c.account_matches && c.date_matches && c.amount_matches && c.direction_matches);
  return classifyScoredQboCandidates(scored);
}

function classifyScoredQboCandidates(scored = []) {
  const deterministic = scored.filter((c) => c.deterministic);
  if (deterministic.length === 1) return { confidence: "DETERMINISTIC_EXISTING", candidates: deterministic };
  if (deterministic.length > 1) return { confidence: "AMBIGUOUS", candidates: deterministic };
  const strong = scored.filter((c) => c.payee_matches);
  if (strong.length === 1) return { confidence: "HIGH_CONFIDENCE_PROBABLE_DUPLICATE", candidates: strong };
  if (strong.length > 1) return { confidence: "AMBIGUOUS", candidates: strong };
  if (scored.length > 0 && scored.every((c) => c.payee_conflicts)) {
    return { confidence: "LOW_CONFIDENCE_FUZZY", candidates: scored };
  }
  if (scored.length > 0) return { confidence: "AMBIGUOUS", candidates: scored };
  return { confidence: "NO_MATCH", candidates: [] };
}

function summarizeQboDuplicateCandidates(candidates = []) {
  return candidates.slice(0, 5).map((c) => ({
    qbo_txn_id: c.qbo_txn_id,
    qbo_txn_type: c.qbo_txn_type,
    txn_date: c.txn_date,
    amount: c.amount,
    account_matches: c.account_matches,
    date_matches: c.date_matches,
    amount_matches: c.amount_matches,
    payee_matches: c.payee_matches,
    payee_conflicts: c.payee_conflicts,
    payee_or_memo: c.payee_or_memo,
    source_qbo_account_id: c.source_qbo_account_id,
    source_qbo_account_name: c.source_qbo_account_name,
    destination_qbo_account_id: c.destination_qbo_account_id,
    destination_qbo_account_name: c.destination_qbo_account_name,
  }));
}

export function isRejectedSoftDuplicateCandidate(item = {}, candidate = {}, { manual = false } = {}) {
  const durableDecision = item?.meta?.duplicate_override_decision || {};
  // Scheduled recovery is server-persisted and bound to this source identity.
  // It suppresses only the reviewed other charge, never deterministic evidence
  // or newly discovered candidates. Existing manual override semantics stay intact.
  if (durableDecision.decision_version === 4 && durableDecision.source === "posting_eligibility_distinct_charge" &&
      durableDecision.business_id === item.business_id && durableDecision.transaction_id === item.transaction_id &&
      durableDecision.selected_qbo_account_id === item.final_qbo_account_id &&
      item.meta?.distinct_charge_schedule?.fingerprint && candidate?.deterministic !== true) {
    const schedule = item.meta.distinct_charge_schedule;
    const evidence = Array.isArray(schedule.conflicts)
      ? schedule.conflicts.find(conflict => conflict.qbo_txn_id === candidate.qbo_txn_id)
      : schedule;
    if (!evidence) return false;
    if ((evidence.date && evidence.date !== candidate.txn_date) ||
        (evidence.amount != null && Number(evidence.amount) !== Number(candidate.amount)) ||
        (evidence.source_account_id && evidence.source_account_id !== candidate.source_qbo_account_id)) return false;
    return (durableDecision.reviewed_candidates || []).some(reviewed =>
      reviewed.qbo_txn_id === candidate.qbo_txn_id && reviewed.consumed_by_another_transaction === true &&
      reviewed.qbo_txn_id === evidence.qbo_txn_id &&
      ["purchase", "creditcardcharge"].includes(String(candidate.qbo_txn_type).toLowerCase()) &&
      ["purchase", "creditcardcharge"].includes(String(reviewed.qbo_txn_type).toLowerCase()));
  }
  if (durableDecision.decision_version === 5) {
    const material = durableDecision.transaction_fingerprint || {};
    if (!manual || durableDecision.source !== "monthly_review_handled" ||
        durableDecision.business_id !== item.business_id || durableDecision.transaction_id !== item.transaction_id ||
        durableDecision.selected_qbo_account_id !== item.final_qbo_account_id || candidate.deterministic === true || candidate.review_owner_changed === true ||
        material.date !== item.date || Number(material.amount) !== Number(item.amount) ||
        material.plaid_account_id !== item.plaid_account_id || material.direction !== item.direction) return false;
    const compatibleType = (a, b) => isSupportedDuplicateReviewCandidate(a) && reviewedCandidateIdentity(a).type === reviewedCandidateIdentity(b).type;
    return (durableDecision.reviewed_candidates || []).some(reviewed =>
      reviewed.consumed_by_another_transaction === true && reviewed.qbo_txn_id === candidate.qbo_txn_id &&
      compatibleType(reviewed, candidate) &&
      reviewed.txn_date === candidate.txn_date && Number(reviewed.amount) === Number(candidate.amount) &&
      reviewed.source_qbo_account_id === candidate.source_qbo_account_id &&
      reviewed.destination_qbo_account_id === candidate.destination_qbo_account_id);
  }
  // Candidate identity is provider-boundary data. Intuit returns PascalCase
  // objects while discovery and persisted decisions use canonical snake_case.
  // Normalize identity here so every supported entity follows one contract.
  const candidateId = String(candidate?.qbo_txn_id || candidate?.qbo_entity_id || candidate?.Id || candidate?.id || "");
  const candidateType = String(candidate?.qbo_txn_type || candidate?.qbo_entity_type || candidate?.EntityType || candidate?.entityType || candidate?.type || "").toLowerCase();
  if (
    manual === true &&
    durableDecision.decision === "categorize_as_new_despite_duplicate_risk" &&
    Number(durableDecision.decision_version || 0) >= 3 &&
    Array.isArray(durableDecision.reviewed_candidates)
  ) {
    return durableDecision.reviewed_candidates.some((reviewed) => {
      const reviewedId = String(reviewed?.qbo_txn_id || reviewed?.qbo_entity_id || reviewed?.Id || reviewed?.id || "");
      const reviewedType = String(reviewed?.qbo_txn_type || reviewed?.qbo_entity_type || reviewed?.EntityType || reviewed?.entityType || reviewed?.type || "").toLowerCase();
      // Inclusion in a validated v3 decision is the authority. The candidate's
      // pre-decision classification (available/consumed) must not be reused as
      // its post-decision disposition.
      return reviewedId && reviewedId === candidateId && (!reviewedType || !candidateType || reviewedType === candidateType);
    });
  }
  const decision = item?.meta?.incoming_deposit_resolution || {};
  if (manual !== true || decision.source !== "monthly_review_force_post" || Number(decision.decision_version || 0) < 2 || decision.duplicate_risk_acknowledged !== true || decision.candidate_disposition !== "rejected_as_distinct_transaction") return false;
  const reviewedId = String(decision.reviewed_duplicate_candidate_id || "");
  const reviewedType = String(decision.reviewed_duplicate_candidate?.qbo_txn_type || decision.reviewed_duplicate_candidate?.qbo_entity_type || "").toLowerCase();
  return Boolean(reviewedId && candidateId && reviewedId === candidateId && (!reviewedType || !candidateType || reviewedType === candidateType));
}

export function excludeReviewedInformationalDuplicateCandidates(item = {}, candidates = [], { manual = false } = {}) {
  return (candidates || []).filter((candidate) => !isRejectedSoftDuplicateCandidate(item, candidate, { manual }));
}

function duplicateChallengeId({ item, requestId, candidates = [] }) {
  const identities = summarizeQboDuplicateCandidates(candidates)
    .map((candidate) => `${candidate.qbo_txn_type || ""}:${candidate.qbo_txn_id || ""}`)
    .sort()
    .join("|");
  return crypto.createHash("sha256")
    .update(`${item.business_id}|${item.transaction_id}|${requestId}|${identities}|manual-fuzzy-v1`)
    .digest("hex");
}

function cleanDuplicateDisplayName(value = "") {
  return String(value || "")
    .replace(/^\d+\s+/, "")
    .replace(/posted by bizzi\s+ref\s+[a-z0-9]+\s+/gi, "")
    .replace(/\s+posted by bizzi.*$/gi, "")
    .replace(/\s+payment\s+id\s+[a-z0-9]+.*$/gi, "")
    .replace(/\s+zelle\s+payment\s+from.*$/gi, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\b\w/g, (letter) => letter.toUpperCase()) || "QuickBooks transaction";
}

async function recordManualFuzzyDuplicateChallenge({ item, bankTxn, requestId, confidence, candidates }) {
  const candidateSummary = summarizeQboDuplicateCandidates(candidates).map((candidate) => ({
    ...candidate,
    display_name: cleanDuplicateDisplayName(candidate.payee_or_memo),
  }));
  const challengeId = duplicateChallengeId({ item, requestId, candidates });
  const nowIso = getNowIso();
  const challengeExpiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
  await supabase.from("qbo_posted_transactions").update({
    status: "pending",
    processing_started_at: null,
    lease_expires_at: null,
    last_error: null,
    error: null,
    response_summary: { duplicate_detection_confidence: confidence, candidates: candidateSummary, confirmation_required: true },
    updated_at: nowIso,
  }).eq("business_id", item.business_id).eq("transaction_id", item.transaction_id).eq("request_id", requestId);
  await supabase.from("transaction_categorizations").update({
    post_error: null,
    meta: {
      ...(item.meta || {}),
      posting_in_progress: false,
      possible_qbo_duplicate: true,
      qbo_duplicate_detection_confidence: confidence,
      qbo_duplicate_candidates: candidateSummary,
      qbo_duplicate_challenge_id: challengeId,
      qbo_duplicate_challenge_expires_at: challengeExpiresAt,
    },
  }).eq("business_id", item.business_id).eq("transaction_id", item.transaction_id);
  return {
    ok: true,
    outcome: "confirmation_required",
    reason: "possible_qbo_match",
    challenge_id: challengeId,
    challenge_expires_at: challengeExpiresAt,
    transaction: {
      id: item.transaction_id,
      display_name: buildQboDisplayName(bankTxn, "Transaction"),
      date: getAccountingDateFromBankTransaction(bankTxn),
      amount: Number(bankTxn?.amount || 0),
      destination_account_name: item.final_qbo_account_name || null,
    },
    candidates: candidateSummary,
  };
}

function summarizePostingError(err) {
  return err?.postingError || normalizePostingError(err, {
    stage: "qbo_create",
    referenceId: err?.qbo_request_id || null,
    qboWriteStarted: true,
  });
}

function resolveQboTxnType(item, bankTxn, mapping) {
  item = applySpecializedTypeAuthority(item);
  const mappedType = (mapping?.qbo_account_type || "").toLowerCase();
  const isBank = mappedType === "bank";
  const isCreditCard = mappedType === "creditcard" || mappedType === "credit_card" || mappedType === "credit card";
  const creditResolution = item?.meta?.credit_card_inflow_resolution?.resolution_type || null;
  const durableCcPaymentPair = Boolean(item?.meta?.cc_payment_pair_id);
  const looksCcMeta =
    creditResolution === "match_credit_card_payment" ||
    durableCcPaymentPair ||
    (!creditResolution && (
      item?.meta?.taxonomy_type === "cc_payment" ||
      item?.meta?.cc_payment_bank_qbo_account_id ||
      item?.meta?.cc_payment_cc_qbo_account_id ||
      item?.meta?.cc_payment_mapping_confidence
    ));
  if (looksCcMeta) return "Transfer";
  if (item?.meta?.taxonomy_type === "split_transaction" || item?.meta?.split_transaction_status === "confirmed") {
    if ((isBank || isCreditCard) && isOutflowLike(bankTxn)) return "Purchase";
    return null;
  }
  if (!item?.final_qbo_account_id) return null;
  if (!isBank && !isCreditCard) return null;
  const amount = Number(bankTxn?.amount || 0);
  if (!Number.isFinite(amount) || amount === 0) return null;
  if (isCreditCard && isInflowLike(bankTxn) && ["merchant_refund", "credit_card_statement_credit"].includes(creditResolution)) return "CreditCardCredit";
  if (item?.meta?.taxonomy_type && item.meta.taxonomy_type !== "cc_payment") return null;
  if (isBank && isOutflowLike(bankTxn)) return "Purchase";
  if (isBank && isInflowLike(bankTxn)) return "Deposit";
  if (isCreditCard && isOutflowLike(bankTxn)) return "CreditCardCharge";
  return null;
}

function classifyVendorEnsureOutcome(result, err = null, fallbackStage = "qbo_vendor_lookup") {
  const rawReason = err?.message || result?.reason || "vendor_mapping_required";
  const reason = String(rawReason || "vendor_mapping_required");
  const diagnostics = err?.vendorDiagnostics || result?.vendorDiagnostics || null;
  const reviewReasons = new Set([
    "ambiguous",
    "display_name_conflict",
    "probable_requires_review",
    "vendor_mapping_invalid",
    "vendor_qbo_name_conflict",
    "vendor_qbo_validation_failed",
    "vendor_qbo_create_unsupported",
    "weak_memo_evidence",
    "blocked_taxonomy",
    "blocked_taxonomy_memo",
    "check_without_confirmed_payee",
    "payroll_ambiguous",
    "unclear_or_non_vendor_name",
  ]);
  const retryReasons = new Set([
    "vendor_creation_in_progress",
    "qbo_vendor_create_unknown",
    "vendor_qbo_create_unknown",
    "vendor_qbo_lookup_failed",
    "vendor_qbo_rate_limited",
    "vendor_qbo_timeout",
    "qbo_client_unavailable",
    "qbo_client_unavailable:no_active_token_row",
  ]);
  if (err) {
    const classified = classifyQboVendorProviderError(err, diagnostics?.stage || fallbackStage);
    return {
      reason: classified.code || (reason.includes("timeout") ? "vendor_qbo_timeout" : "vendor_provider_unavailable"),
      diagnostics: classified,
      review: false,
      retryable: classified.retryable !== false,
      reconnectRequired: classified.reconnect_required === true,
    };
  }
  if (diagnostics) {
    return {
      reason: diagnostics.code || reason,
      diagnostics,
      review: result?.needsReview === true || diagnostics.retryable === false,
      retryable: diagnostics.retryable !== false,
      reconnectRequired: diagnostics.reconnect_required === true,
    };
  }
  if (reason === "qbo_client_unavailable" || reason === "qbo_client_unavailable:no_active_token_row") {
    return {
      reason: "vendor_qbo_auth_required",
      diagnostics: {
        stage: "qbo_client_acquisition",
        code: "vendor_qbo_auth_required",
        retryable: false,
        reconnect_required: true,
      },
      review: false,
      retryable: false,
      reconnectRequired: true,
    };
  }
  if (result?.unknown) return { reason: "vendor_qbo_create_unknown", review: false, retryable: true };
  if (result?.deferred) return { reason: "vendor_create_pending", review: false, retryable: true };
  if (result?.needsReview || reviewReasons.has(reason)) return { reason, review: true, retryable: false };
  if (retryReasons.has(reason) || result?.ok === false) return { reason, review: false, retryable: true };
  return { reason: "vendor_mapping_required", review: true, retryable: false };
}

async function markVendorPostingBlocked({ item, requestId, requirement, outcome, vendorResult = null }) {
  const nowIso = getNowIso();
  const currentRetries = Number(item?.meta?.post_retry_count || 0);
  const nextRetries = outcome.retryable ? currentRetries + 1 : currentRetries;
  const nextAttemptIso = outcome.retryable && nextRetries < MAX_RETRIES
    ? new Date(Date.parse(nowIso) + computeBackoffMs(nextRetries)).toISOString()
    : null;
  const operationState = item?.meta?.merchant_group_operation_id
    ? outcome.review
      ? "blocked"
      : nextAttemptIso
      ? "retry_scheduled"
      : "failed"
    : null;
  const meta = {
    ...(item.meta || {}),
    posting_in_progress: false,
    vendor_posting_required: requirement?.required === true,
    vendor_post_block_reason: outcome.reason,
    post_block_reason: outcome.reason,
    post_retry_count: outcome.retryable ? nextRetries : item?.meta?.post_retry_count ?? null,
    next_post_attempt_at: nextAttemptIso,
    vendor_review_canonical_vendor_id: vendorResult?.canonical_vendor_id || vendorResult?.canonicalVendor?.id || null,
    vendor_review_actions: outcome.review ? ["use_existing_vendor", "create_bizzi_vendor"] : [],
    vendor_failure_stage: outcome.diagnostics?.stage || null,
    vendor_failure_code: outcome.diagnostics?.code || outcome.reason,
    vendor_failure_provider_code: outcome.diagnostics?.provider_code || null,
    vendor_failure_http_status: outcome.diagnostics?.http_status || null,
    vendor_failure_retryable: outcome.retryable === true,
    vendor_failure_reconnect_required: outcome.reconnectRequired === true,
  };
  if (operationState) {
    meta.merchant_group_operation_state = operationState;
    meta.merchant_group_operation_stage = operationState;
    meta.merchant_group_operation_lease_expires_at = null;
    meta.merchant_group_operation_failure_code = outcome.reason;
    meta.merchant_group_operation_failure_message = outcome.diagnostics?.message || outcome.reason;
    meta.merchant_group_operation_failed_at = nowIso;
  }
  const update = {
    status: outcome.review ? postingFailureStatus(item.status) : item.status,
    post_error: outcome.reason,
    post_after: nextAttemptIso,
    last_post_attempt_at: nowIso,
    meta,
  };
  if (outcome.review) {
    update.post_after = null;
  }
  console.warn("[books-post] vendor gate blocked", {
    businessId: item.business_id,
    transactionId: item.transaction_id,
    reason: outcome.reason,
    stage: outcome.diagnostics?.stage || null,
    provider_code: outcome.diagnostics?.provider_code || null,
    http_status: outcome.diagnostics?.http_status || null,
    retryable: outcome.retryable === true,
    reconnect_required: outcome.reconnectRequired === true,
  });
  await insertPostAttempt({
    businessId: item.business_id,
    transactionId: item.transaction_id,
    status: outcome.review ? "skipped" : "failed",
    errorMessage: outcome.reason,
    retryCount: outcome.retryable ? nextRetries : (Number(item?.meta?.post_retry_count || 0) || null),
    postAfter: item?.post_after || null,
    payloadSummary: {
      categorization_status: item?.status || null,
      final_qbo_account_id: item?.final_qbo_account_id || null,
      final_qbo_account_name: item?.final_qbo_account_name || null,
      qbo_request_id: requestId || null,
    },
    responseSummary: {
      vendor_required: requirement?.required === true,
      retryable: outcome.retryable === true,
      needs_review: outcome.review === true,
      reconnect_required: outcome.reconnectRequired === true,
      failure_stage: outcome.diagnostics?.stage || null,
      failure_code: outcome.diagnostics?.code || outcome.reason,
      provider_code: outcome.diagnostics?.provider_code || null,
      http_status: outcome.diagnostics?.http_status || null,
      vendor_result_reason: vendorResult?.reason || null,
    },
    attemptedAt: nowIso,
  });
  // The QBO intent is claimed before the vendor gate runs. A gate decision made
  // before any QBO create must release that lease; otherwise the durable intent
  // remains "processing" until its lease expires and misrepresents external work.
  await supabase
    .from("qbo_posted_transactions")
    .update({
      status: outcome.retryable ? "pending" : "failed",
      processing_started_at: null,
      lease_expires_at: null,
      last_error: {
        stage: outcome.diagnostics?.stage || "vendor_payee_gate",
        code: outcome.diagnostics?.code || outcome.reason,
        retryable: outcome.retryable === true,
      },
      error: outcome.reason,
      updated_at: nowIso,
    })
    .eq("business_id", item.business_id)
    .eq("transaction_id", item.transaction_id)
    .eq("request_id", requestId);
  await supabase
    .from("transaction_categorizations")
    .update(update)
    .eq("business_id", item.business_id)
    .eq("transaction_id", item.transaction_id);
}

async function ensureRequiredVendorBeforePosting({ item, bank, qboTxnType, requestId, qboClient = null, tokenRow = null, manual = false }) {
  const taxonomyMeta = { ...(item?.meta || {}), taxonomy_type: item?.meta?.taxonomy_type || null };
  const requirement = getVendorPostingRequirement({ bankTxn: bank, taxonomyMeta, qboTxnType });
  if (!requirement.required) return { ok: true, requirement };
  const ordinaryOutflow =
    ["Purchase", "CreditCardCharge"].includes(qboTxnType) &&
    isOutflowLike(bank) &&
    Boolean(item?.final_qbo_account_id) &&
    !item?.meta?.taxonomy_type &&
    !item?.meta?.cc_payment_pair_id;
  if (ordinaryOutflow && !(String(bank?.qbo_entity_type || "").toLowerCase() === "vendor" && bank?.qbo_entity_id)) {
    // EntityRef is optional on ordinary QBO purchases. A final persisted GL is
    // the accounting authority; weak payee evidence must not become a terminal
    // posting failure or trigger provider-side vendor creation.
    bank.qbo_entity_type = null;
    bank.qbo_entity_id = null;
    bank.posting_display_name = null;
    return { ok: true, requirement, softReviewBypass: { authority: "final_persisted_gl", reason: "ordinary_outflow_vendor_optional" } };
  }
  let vendorEnsure = null;
  const vendorSubtimings = {};
  const vendorTotalStart = Date.now();
  try {
    if (
      String(bank?.qbo_entity_type || "").toLowerCase() === "vendor" &&
      bank?.qbo_entity_id &&
      tokenRow?.realm_id
    ) {
      const lookupStart = Date.now();
      const { data: mapping, error: mappingError } = await supabase
        .from("business_qbo_vendor_mappings")
        .select("id,canonical_vendor_id,qbo_vendor_id,qbo_display_name,status,last_validated_at,updated_at")
        .eq("business_id", item.business_id)
        .eq("realm_id", tokenRow.realm_id)
        .eq("qbo_env", qboEnvName)
        .eq("qbo_vendor_id", String(bank.qbo_entity_id))
        .eq("status", "active")
        .order("updated_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      vendorSubtimings.active_mapping_lookup_ms = Date.now() - lookupStart;
      const canonicalMatches =
        !bank?.canonical_vendor_id ||
        !mapping?.canonical_vendor_id ||
        String(bank.canonical_vendor_id) === String(mapping.canonical_vendor_id);
      if (!mappingError && mapping?.qbo_vendor_id && canonicalMatches) {
        bank.qbo_entity_type = "vendor";
        bank.qbo_entity_id = String(mapping.qbo_vendor_id);
        bank.posting_display_name =
          mapping.qbo_display_name ||
          bank.counterparty_name ||
          bank.merchant_name ||
          null;
        vendorSubtimings.total_ms = Date.now() - vendorTotalStart;
        return {
          ok: true,
          requirement,
          vendorEnsure: {
            qbo_entity_type: "vendor",
            qbo_entity_id: String(mapping.qbo_vendor_id),
            vendor_name: mapping.qbo_display_name || bank.posting_display_name || null,
            canonical_vendor_id: mapping.canonical_vendor_id || bank.canonical_vendor_id || null,
            vendor_validation_mode: "validated_bank_vendor_ref",
            vendor_subtimings: vendorSubtimings,
          },
        };
      }
      vendorSubtimings.active_mapping_result = mappingError
        ? "lookup_error"
        : mapping?.qbo_vendor_id
        ? "canonical_mismatch"
        : "not_found";
    }
    const resolveStart = Date.now();
    const payeeResolution = await resolvePayee({ businessId: item.business_id, txn: bank });
    vendorSubtimings.resolve_payee_ms = Date.now() - resolveStart;
    const ensureStart = Date.now();
    vendorEnsure = await ensureQboVendorForTransaction({
      businessId: item.business_id,
      bankTxn: bank,
      payeeResolution,
      taxonomyMeta,
      source: "posting",
      createdBy: "bizzi",
      qboClient,
      tokenRow,
    });
    vendorSubtimings.ensure_qbo_vendor_ms = Date.now() - ensureStart;
    vendorSubtimings.total_ms = Date.now() - vendorTotalStart;
  } catch (err) {
    const message = String(err?.message || err || "").toLowerCase();
    const fallbackStage = /quickbooks|qbo_client|token|reconnect|auth/.test(message)
      ? "qbo_client_acquisition"
      : "canonical_vendor_db";
    const outcome = classifyVendorEnsureOutcome(null, err, fallbackStage);
    const manualDecision = decideManualPostingGate({
      item,
      reason: outcome.reason,
      gate: "vendor_payee",
      explicitManualPost: manual === true,
    });
    if (manualDecision.allowed && manualDecision.bypassed) {
      // A soft vendor-confidence override means "post without a vendor", not
      // "trust whatever vendor-shaped values happened to arrive on the bank
      // transaction". Clear unvalidated values before payload construction.
      bank.qbo_entity_type = null;
      bank.qbo_entity_id = null;
      bank.posting_display_name = null;
      log.info("[books-post] manual approval bypassed soft vendor review gate", {
        business_id: item.business_id,
        transaction_id: item.transaction_id,
        operation_id: item?.meta?.manual_approval?.operation_id || null,
        authority: manualDecision.authority,
        reason: outcome.reason,
      });
      return { ok: true, requirement, softReviewBypass: manualDecision };
    }
    await markVendorPostingBlocked({ item, requestId, requirement, outcome });
    return { ok: false, requirement, outcome };
  }
  if (vendorEnsure?.qbo_entity_id && (vendorEnsure.qbo_entity_type || "").toLowerCase() === "vendor") {
    vendorEnsure.vendor_subtimings = vendorEnsure.vendor_subtimings || vendorSubtimings;
    bank.qbo_entity_type = "vendor";
    bank.qbo_entity_id = vendorEnsure.qbo_entity_id;
    bank.posting_display_name =
      vendorEnsure.vendor_name ||
      vendorEnsure.qbo_display_name ||
      vendorEnsure.qboDisplayName ||
      vendorEnsure.canonicalVendor?.display_name ||
      bank.counterparty_name ||
      bank.merchant_name ||
      null;
    return { ok: true, requirement, vendorEnsure };
  }
  const outcome = classifyVendorEnsureOutcome(vendorEnsure);
  const manualDecision = decideManualPostingGate({
    item,
    reason: outcome.reason,
    gate: "vendor_payee",
    explicitManualPost: manual === true,
  });
  if (manualDecision.allowed && manualDecision.bypassed) {
    bank.qbo_entity_type = null;
    bank.qbo_entity_id = null;
    bank.posting_display_name = null;
    log.info("[books-post] manual approval bypassed soft vendor review gate", {
      business_id: item.business_id,
      transaction_id: item.transaction_id,
      operation_id: item?.meta?.manual_approval?.operation_id || null,
      authority: manualDecision.authority,
      reason: outcome.reason,
    });
    return { ok: true, requirement, vendorEnsure, softReviewBypass: manualDecision };
  }
  await markVendorPostingBlocked({ item, requestId, requirement, outcome, vendorResult: vendorEnsure });
  return { ok: false, requirement, outcome, vendorEnsure };
}

async function claimQboPostingIntent({
  businessId,
  transactionId,
  realmId,
  qboTxnType,
  requestId,
  idempotencyKey,
  payloadSummary,
}) {
  const { data, error } = await supabase.rpc("claim_qbo_posting_intent", {
    p_business_id: businessId,
    p_transaction_id: transactionId,
    p_realm_id: realmId,
    p_qbo_env: qboEnvName,
    p_qbo_txn_type: qboTxnType,
    p_request_id: requestId,
    p_idempotency_key: idempotencyKey,
    p_payload_summary: payloadSummary || null,
    p_now: getNowIso(),
    p_lease_seconds: 600,
  });
  if (error) throw new Error(`claim_qbo_posting_intent_failed:${error?.message || error?.code || "unknown"}`);
  return {
    claimed: data?.claimed === true,
    alreadyPosted: data?.already_posted === true,
    intent: data?.intent || null,
  };
}

async function fetchExistingQboPostingIntent(businessId, transactionId) {
  const { data, error } = await supabase
    .from("qbo_posted_transactions")
    .select("business_id,transaction_id,qbo_env,realm_id,qbo_txn_type,request_id,idempotency_key,status,qbo_txn_id,posted_at")
    .eq("business_id", businessId)
    .eq("transaction_id", transactionId)
    .maybeSingle();
  if (error && !isMissingRelationError(error)) throw error;
  return data || null;
}

async function recordQboPostingSuccess({ businessId, transactionId, requestId, result, payloadSummary, responseSummary }) {
  const postedIso = getNowIso();
  const { data, error } = await supabase
    .from("qbo_posted_transactions")
    .update({
      status: "posted",
      qbo_txn_id: result?.id || null,
      qbo_txn_type: result?.type || null,
      qbo_sync_token: result?.syncToken || null,
      posted_at: postedIso,
      processing_started_at: null,
      lease_expires_at: null,
      last_error: null,
      error: null,
      payload_summary: payloadSummary || null,
      response_summary: responseSummary || null,
      response: result?.raw || result || null,
      updated_at: postedIso,
    })
    .eq("business_id", businessId)
    .eq("transaction_id", transactionId)
    .eq("request_id", requestId)
    .select("id")
    .maybeSingle();
  if (error) throw error;
  if (!data?.id) throw new Error("qbo_posting_receipt_update_failed");
  return postedIso;
}

function logPostSuccessStage(stage, { businessId, transactionId, requestId, qboTxnId, qboTxnType, correlationId = null, warning = null } = {}) {
  log.info("[books-post] post-success reconciliation", {
    stage,
    business_id: businessId || null,
    transaction_id: transactionId || null,
    operation_id: requestId || null,
    correlation_id: correlationId || requestId || null,
    qbo_txn_id: qboTxnId || null,
    qbo_txn_type: qboTxnType || null,
    warning,
  });
}

export async function finalizeCategorizationAfterQboSuccess({
  db = supabase,
  item,
  businessId,
  transactionId,
  requestId,
  qboTxnId,
  qboTxnType,
  postedAt,
  manual = false,
  maxAttempts = 2,
} = {}) {
  const sameReceipt = (row) => Boolean(
    row?.qbo_txn_id && String(row.qbo_txn_id) === String(qboTxnId) && row.status === "posted"
  );
  let current = item || null;
  for (let attempt = 1; attempt <= Math.max(1, maxAttempts); attempt += 1) {
    if (sameReceipt(current)) return { ok: true, reconciled: attempt > 1, row: current };
    const retainedMeta = { ...(current?.meta || item?.meta || {}) };
    for (const key of [
      "possible_qbo_duplicate",
      "qbo_duplicate_detection_confidence",
      "qbo_duplicate_candidates",
      "qbo_duplicate_challenge_id",
      "qbo_duplicate_review_message",
      "qbo_duplicate_review_actions",
      "post_anyway_requires_confirmation",
    ]) delete retainedMeta[key];
    const nextMeta = {
      ...retainedMeta,
      posting_in_progress: false,
      post_retry_count: null,
      next_post_attempt_at: null,
      manual_post: manual === true,
      qbo_request_id: requestId,
      ...(hasAuthorizedMonthlyReviewApproval(current || item) ? { manual_approval_state: "qbo_posted" } : {}),
      ...(current?.meta?.merchant_group_operation_id || item?.meta?.merchant_group_operation_id
        ? {
            merchant_group_operation_state: "posted",
            merchant_group_operation_stage: "posted",
            merchant_group_operation_lease_expires_at: null,
          }
        : {}),
    };
    let query = db
      .from("transaction_categorizations")
      .update({
        status: "posted",
        qbo_txn_id: qboTxnId,
        qbo_txn_type: qboTxnType || null,
        posted_at: postedAt,
        reconciled_at: postedAt,
        post_error: null,
        post_after: null,
        last_post_attempt_at: postedAt,
        meta: nextMeta,
      })
      .eq("business_id", businessId)
      .eq("transaction_id", transactionId);
    if (current?.updated_at) query = query.eq("updated_at", current.updated_at);
    const { data, error } = await query
      .select("transaction_id,status,qbo_txn_id,qbo_txn_type,posted_at,post_error,meta,updated_at")
      .maybeSingle();
    if (!error && sameReceipt(data)) return { ok: true, reconciled: attempt > 1, row: data };

    logPostSuccessStage("local_finalize_conflict", {
      businessId,
      transactionId,
      requestId,
      qboTxnId,
      qboTxnType,
      warning: error?.code || error?.message || "conditional_update_returned_no_row",
    });
    const { data: reread, error: rereadError } = await db
      .from("transaction_categorizations")
      .select("transaction_id,status,qbo_txn_id,qbo_txn_type,posted_at,post_error,meta,updated_at")
      .eq("business_id", businessId)
      .eq("transaction_id", transactionId)
      .maybeSingle();
    if (rereadError) throw rereadError;
    if (sameReceipt(reread)) {
      logPostSuccessStage("local_finalize_reconciled", { businessId, transactionId, requestId, qboTxnId, qboTxnType });
      return { ok: true, reconciled: true, row: reread };
    }
    current = reread;
  }
  const err = new Error("qbo_succeeded_local_finalize_pending");
  err.code = "qbo_succeeded_local_finalize_pending";
  err.qbo_write_succeeded = true;
  err.qbo_request_id = requestId;
  err.child_operation_id = requestId;
  throw err;
}

async function recordQboExistingLink({ businessId, transactionId, requestId, result, payloadSummary, responseSummary }) {
  const postedIso = getNowIso();
  const { data, error } = await supabase
    .from("qbo_posted_transactions")
    .update({
      status: "posted",
      qbo_txn_id: result?.id || null,
      qbo_txn_type: result?.type || null,
      qbo_sync_token: result?.syncToken || null,
      posted_at: postedIso,
      processing_started_at: null,
      lease_expires_at: null,
      last_error: null,
      error: null,
      payload_summary: payloadSummary || null,
      response_summary: responseSummary || null,
      response: result?.raw || result || null,
      updated_at: postedIso,
    })
    .eq("business_id", businessId)
    .eq("transaction_id", transactionId)
    .eq("request_id", requestId)
    .select("id")
    .maybeSingle();
  if (error) throw error;
  if (!data?.id) throw new Error("qbo_posting_receipt_update_failed");
  return postedIso;
}

async function markPossibleQboDuplicate({
  item,
  requestId,
  confidence,
  candidates,
  errorCode = "possible_qbo_duplicate",
  reviewMessage = "This transaction may already exist in QuickBooks.",
  reviewActions = ["link_existing_quickbooks_transaction", "post_anyway"],
}) {
  const nowIso = getNowIso();
  const candidateSummary = summarizeQboDuplicateCandidates(candidates);
  await supabase
    .from("qbo_posted_transactions")
    .update({
      status: "pending",
      processing_started_at: null,
      lease_expires_at: null,
      last_error: {
        message: errorCode,
        confidence,
        candidates: candidateSummary,
      },
      error: errorCode,
      response_summary: {
        duplicate_detection_confidence: confidence,
        candidates: candidateSummary,
      },
      updated_at: nowIso,
    })
    .eq("business_id", item.business_id)
    .eq("transaction_id", item.transaction_id)
    .eq("request_id", requestId);
  await supabase
    .from("transaction_categorizations")
    .update({
      status: postingFailureStatus(item.status),
      post_after: null,
      post_error: errorCode,
      last_post_attempt_at: nowIso,
      meta: {
        ...(item.meta || {}),
        possible_qbo_duplicate: true,
        qbo_duplicate_detection_confidence: confidence,
        qbo_duplicate_candidates: candidateSummary,
        qbo_duplicate_review_message: reviewMessage,
        qbo_duplicate_review_actions: errorCode === "possible_qbo_duplicate"
          ? ["link_existing_quickbooks_transaction", "post_anyway"]
          : reviewActions,
        post_anyway_requires_confirmation: errorCode === "possible_qbo_duplicate" ? true : reviewActions.includes("post_anyway"),
        posting_in_progress: false,
      },
    })
    .eq("business_id", item.business_id)
    .eq("transaction_id", item.transaction_id);
}

async function recordQboPostingNoResult({ businessId, transactionId, requestId, reason }) {
  const { data, error } = await supabase
    .from("qbo_posted_transactions")
    .update({
      status: "failed",
      processing_started_at: null,
      lease_expires_at: null,
      last_error: { message: reason || "posting_returned_no_result" },
      error: reason || "posting_returned_no_result",
      updated_at: getNowIso(),
    })
    .eq("business_id", businessId)
    .eq("transaction_id", transactionId)
    .eq("request_id", requestId)
    .select("id")
    .maybeSingle();
  if (error) throw error;
  if (!data?.id) throw new Error("qbo_posting_receipt_update_failed");
}

async function recordQboPostingUnknown({ businessId, transactionId, requestId, err }) {
  const errorPayload = summarizePostingError(err);
  const { data, error } = await supabase
    .from("qbo_posted_transactions")
    .update({
      status: "unknown",
      processing_started_at: null,
      lease_expires_at: null,
      last_error: errorPayload,
      error: errorPayload.message || "qbo_post_outcome_unknown",
      response_summary: { qbo_write_may_have_occurred: true },
      updated_at: getNowIso(),
    })
    .eq("business_id", businessId)
    .eq("transaction_id", transactionId)
    .eq("request_id", requestId)
    .select("id")
    .maybeSingle();
  if (error) throw error;
  if (!data?.id) throw new Error("qbo_posting_receipt_update_failed");
}

async function recordQboPostingRejected({ businessId, transactionId, requestId, err, executionContext }) {
  const errorPayload = summarizePostingError(err);
  const rejected=postingAttemptEvidence(executionContext);
  const { data, error } = await supabase
    .from("qbo_posted_transactions")
    .update({
      status: "failed",
      processing_started_at: null,
      lease_expires_at: null,
      last_error: errorPayload,
      error: errorPayload.code || "qbo_transaction_rejected",
      response_summary: {
        ...rejected.payloadSummary,
        rejected_at: rejected.attemptedAt,
        failure_stage: errorPayload.workflow_stage,
        failure_code: errorPayload.code,
        provider_error_code: errorPayload.provider_error_code,
        provider_http_status: errorPayload.provider_http_status,
        provider_correlation_id: errorPayload.provider_correlation_id,
        qbo_write_may_have_occurred: false,
      },
      updated_at: getNowIso(),
    })
    .eq("business_id", businessId)
    .eq("transaction_id", transactionId)
    .eq("request_id", requestId)
    .select("id")
    .maybeSingle();
  if (error) throw error;
  if (!data?.id) throw new Error("qbo_posting_receipt_update_failed");
}

async function insertPostAttempt({
  businessId,
  transactionId,
  status,
  qboTxnId = null,
  qboTxnType = null,
  errorMessage = null,
  retryCount = null,
  postAfter = null,
  payloadSummary = null,
  responseSummary = null,
  attemptedAt = null,
}) {
  if (!postAttemptsTableAvailable) return;
  const row = {
    business_id: businessId,
    transaction_id: transactionId,
    attempted_at: attemptedAt || getNowIso(),
    status,
    qbo_txn_id: qboTxnId,
    qbo_txn_type: qboTxnType,
    error_message: errorMessage,
    retry_count: retryCount,
    post_after: postAfter || null,
    payload_summary: payloadSummary || null,
    response_summary: responseSummary || null,
  };
  const { error } = await supabase.from("bookkeeping_post_attempts").insert(row);
  if (!error) return;
  if (isMissingRelationError(error)) {
    postAttemptsTableAvailable = false;
    if (process.env.NODE_ENV !== "production") {
      log.warn("[books-post] bookkeeping_post_attempts missing; continuing without durable attempt log", {
        message: error?.message || String(error),
      });
    }
    return;
  }
  throw error;
}

function isOutflowLike(bankTxn = {}) {
  const dir = (bankTxn.direction || "").toUpperCase();
  if (dir === "OUTFLOW") return true;
  if (dir === "INFLOW") return false;
  const signed = Number(bankTxn.signed_amount);
  if (Number.isFinite(signed)) return signed < 0;
  const amt = Number(bankTxn.amount);
  if (Number.isFinite(amt)) return amt < 0;
  return false;
}

function isInflowLike(bankTxn = {}) {
  const dir = (bankTxn.direction || "").toUpperCase();
  if (dir === "INFLOW") return true;
  if (dir === "OUTFLOW") return false;
  const signed = Number(bankTxn.signed_amount);
  if (Number.isFinite(signed)) return signed > 0;
  const amt = Number(bankTxn.amount);
  if (Number.isFinite(amt)) return amt > 0;
  return false;
}

function getQboEntityRef(bankTxn = {}, desiredType = "vendor") {
  if (!bankTxn.qbo_entity_id || !bankTxn.qbo_entity_type) return null;
  const t = (bankTxn.qbo_entity_type || "").toLowerCase();
  if (desiredType === "vendor" && t !== "vendor") return null;
  if (desiredType === "customer" && t !== "customer") return null;
  const typeLabel = desiredType === "vendor" ? "Vendor" : "Customer";
  return { value: String(bankTxn.qbo_entity_id), type: typeLabel };
}

async function fetchPending(businessId = null, options = {}) {
  const nowIso = new Date().toISOString();
  const pageSize = Math.max(1, Math.min(Number(options?.pageSize || DUE_QUERY_PAGE_SIZE) || 250, 500));
  const maxRows = Math.max(pageSize, Number(options?.maxRows || MAX_DUE_ROWS_PER_SWEEP) || pageSize);
  const transactionIds = uniqueValues(options?.transactionIds || []);
  const rows = [];
  for (let from = 0; from < maxRows; from += pageSize) {
    const to = Math.min(from + pageSize - 1, maxRows - 1);
    let query = supabase
      .from("transaction_categorizations")
      .select(
        "transaction_id,business_id,status,final_qbo_account_id,final_qbo_account_name,post_after,post_error,meta,qbo_txn_id,decided_by,posting_hold_batch_id"
      )
      .in("status", ["approved", "auto_approved", "failed"])
      .is("qbo_txn_id", null)
      .order("post_after", { ascending: true, nullsFirst: false })
      .order("transaction_id", { ascending: true })
      .range(from, to);
    if (!options?.force) {
      query = query.not("post_after", "is", null).lte("post_after", nowIso);
    }
    if (businessId) query = query.eq("business_id", businessId);
    if (transactionIds.length) query = query.in("transaction_id", transactionIds);
    const { data, error } = await query;

    if (error) throw error;
    rows.push(...(data || []));
    if (!data || data.length < pageSize) break;
  }
  return rows;
}

function uniqueValues(values = []) {
  return Array.from(new Set((values || []).filter(Boolean)));
}

function chunkValues(values = [], size = BANK_PRELOAD_CHUNK_SIZE) {
  const out = [];
  const chunkSize = Math.max(1, Number(size) || 50);
  for (let i = 0; i < values.length; i += chunkSize) out.push(values.slice(i, i + chunkSize));
  return out;
}

function sanitizeError(error) {
  return {
    name: error?.name || null,
    code: error?.code || error?.cause?.code || error?.cause?.errno || null,
    status: error?.status || null,
    message: error?.message || String(error || "unknown_error"),
  };
}

function isTransientPreloadError(error) {
  const code = String(error?.code || error?.cause?.code || error?.cause?.errno || "").toUpperCase();
  const message = String(error?.message || error || "").toLowerCase();
  if (["PGRST301", "42501", "42703", "42P01"].includes(code)) return false;
  return (
    code === "ETIMEDOUT" ||
    code === "ECONNRESET" ||
    code === "ECONNREFUSED" ||
    code === "EAI_AGAIN" ||
    code === "ENOTFOUND" ||
    message.includes("fetch failed") ||
    message.includes("network") ||
    message.includes("timeout") ||
    Number(error?.status) === 429 ||
    Number(error?.status) >= 500
  );
}

async function fetchBankTransactionsChunk(ids = [], businessId) {
  const { data, error } = await supabase
    .from("bank_transactions")
    .select(
      "id,amount,direction,date,name,merchant_name,counterparty_name,merchant_entity_id,counterparties,canonical_vendor_id,plaid_account_id,plaid_transaction_id,transaction_type,check_number,qbo_entity_type,qbo_entity_id,signed_amount,pending,pending_resolution_state,pending_resolution_payload,is_archived,accounting_review_required,accounting_review_reason,category_primary,personal_finance_category"
    )
    .eq("business_id", businessId)
    .in("id", ids);
  if (error) throw error;
  return data || [];
}

async function fetchBankTransactions(ids = [], businessId, options = {}) {
  const uniqueIds = uniqueValues(ids);
  const details = {
    rowsById: {},
    failedIds: [],
    missingIds: [],
    errors: [],
    requestedIds: uniqueIds,
  };
  if (!uniqueIds.length) return options?.returnDetails ? details : {};

  const chunks = chunkValues(uniqueIds, options?.chunkSize || BANK_PRELOAD_CHUNK_SIZE);
  let cursor = 0;
  const workerCount = Math.max(1, Math.min(Number(options?.concurrency || BANK_PRELOAD_CHUNK_CONCURRENCY) || 1, chunks.length));
  async function loadChunk(chunkIndex) {
    const chunk = chunks[chunkIndex];
    for (let attempt = 0; attempt <= BANK_PRELOAD_RETRIES; attempt += 1) {
      try {
        const rows = await fetchBankTransactionsChunk(chunk, businessId);
        const seen = new Set();
        for (const row of rows) {
          if (row.business_id && row.business_id !== businessId) {
            details.errors.push({
              stage: "bank_preload_tenant_validation",
              chunk: chunkIndex + 1,
              id: row.id,
              code: "bank_transaction_business_mismatch",
            });
            continue;
          }
          details.rowsById[row.id] = row;
          seen.add(row.id);
        }
        details.missingIds.push(...chunk.filter((id) => !seen.has(id)));
        return;
      } catch (err) {
        const retryable = isTransientPreloadError(err);
        log.warn("[books-post] bank preload chunk failed", {
          stage: "bank_preload",
          business_id: businessId,
          chunk: chunkIndex + 1,
          chunks: chunks.length,
          id_count: chunk.length,
          retryable,
          attempt: attempt + 1,
          error: sanitizeError(err),
        });
        if (!retryable || attempt >= BANK_PRELOAD_RETRIES) {
          details.failedIds.push(...chunk);
          details.errors.push({
            stage: "bank_preload",
            chunk: chunkIndex + 1,
            ids: chunk,
            retryable,
            error: sanitizeError(err),
          });
          return;
        }
        await sleep(Math.min(250 * 2 ** attempt, 2000));
      }
    }
  }
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < chunks.length) {
        const chunkIndex = cursor;
        cursor += 1;
        await loadChunk(chunkIndex);
      }
    })
  );

  return options?.returnDetails ? details : details.rowsById;
}

async function markTransactionNonPostable(item, reason) {
  await insertPostAttempt({
    businessId: item.business_id,
    transactionId: item.transaction_id,
    status: "skipped",
    errorMessage: reason,
    retryCount: Number(item?.meta?.post_retry_count || 0) || null,
    postAfter: item?.post_after || null,
    responseSummary: { reason },
  });
  const requiresPaymentRematch = reason === "cc_payment_pair_requires_confirmation" || reason === "cc_payment_pair_ambiguous";
  const nextMeta = {
    ...(item.meta || {}),
    post_block_reason: reason,
    posting_in_progress: false,
    next_post_attempt_at: null,
    ...(requiresPaymentRematch
      ? {
          review_reopen_authorized: true,
          review_reopen_reason: "credit_card_payment_pair_requires_confirmation",
          safe_to_auto_handle: false,
          safe_to_auto_post: false,
        }
      : {}),
  };
  if (requiresPaymentRematch) {
    delete nextMeta.auto_approve_reason;
    delete nextMeta.auto_handled_reason;
    delete nextMeta.auto_handle_decision;
  }
  await supabase
    .from("transaction_categorizations")
    .update({
      status: requiresPaymentRematch ? "needs_review" : postingFailureStatus(item.status),
      ...(requiresPaymentRematch ? { review_status: "needs_review", posting_status: "not_scheduled" } : {}),
      post_after: null,
      post_error: requiresPaymentRematch ? null : reason,
      pending_blocked_at: reason === "pending_transaction_not_postable" ? new Date().toISOString() : null,
      accounting_review_required: reason === "plaid_accounting_review_required",
      accounting_review_reason: reason === "plaid_accounting_review_required" ? "plaid_transaction_changed_or_removed_after_qbo_post" : null,
      last_post_attempt_at: new Date().toISOString(),
      meta: nextMeta,
    })
    .eq("business_id", item.business_id)
    .eq("transaction_id", item.transaction_id);
}

async function postCcPaymentToQbo(item, bankTxn, qbo, mapping, requestId) {
  if (!qbo) throw new Error("qbo_client_unavailable");
  if (!bankTxn) throw new Error("missing_bank_transaction");
  const bankId = mapping?.qbo_account_id || item?.meta?.cc_payment_bank_qbo_account_id;
  const ccId = item?.meta?.cc_payment_cc_qbo_account_id;
  if (!bankId || !ccId) throw new Error("cc_payment_mapping_not_safe");
  const amount = Math.abs(Number(bankTxn.amount || 0));
  if (!Number.isFinite(amount) || amount === 0) throw new Error("invalid_amount");
  const txnDate = getAccountingDateFromBankTransaction(bankTxn);
  const { note } = buildQboPostText(bankTxn, "CC payment", requestId);

  const payload = {
    requestId,
    FromAccountRef: { value: String(bankId) },
    ToAccountRef: { value: String(ccId) },
    Amount: amount,
    TxnDate: txnDate,
    PrivateNote: note,
  };
  return createQboTransfer(qbo, payload);
}

function scoreQboTransferCandidate({ entity, pair, requestId }) {
  const text = collectQboText(entity);
  const marker = normalizeMatchText(buildQboPostMarker(requestId));
  const requestText = normalizeMatchText(requestId);
  const fromMatches = String(entity?.FromAccountRef?.value || "") === String(pair.checking_qbo_account_id || "");
  const toMatches = String(entity?.ToAccountRef?.value || "") === String(pair.credit_card_qbo_account_id || "");
  const dateMatches = isNearQboTxnDate(getQboTxnDate(entity), pair.payment_date || pair.matched_date);
  const amountMatches = cents(getQboTxnAmount(entity)) === cents(pair.amount);
  const deterministic = Boolean((requestText && text.includes(requestText)) || (marker && text.includes(marker)));
  return {
    qbo_txn_id: getQboTxnId(entity),
    qbo_txn_type: "Transfer",
    txn_date: getQboTxnDate(entity),
    amount: getQboTxnAmount(entity),
    from_matches: fromMatches,
    to_matches: toMatches,
    date_matches: dateMatches,
    amount_matches: amountMatches,
    deterministic,
    raw: entity,
  };
}

function classifyPreExistingQboTransferMatch({ qboCandidates = [], pair, requestId }) {
  const scored = (qboCandidates || [])
    .map((entity) => scoreQboTransferCandidate({ entity, pair, requestId }))
    .filter((c) => c.qbo_txn_id && c.from_matches && c.to_matches && c.date_matches && c.amount_matches);
  const deterministic = scored.filter((c) => c.deterministic);
  if (deterministic.length === 1) return { confidence: "DETERMINISTIC_EXISTING", candidates: deterministic };
  if (deterministic.length > 1) return { confidence: "AMBIGUOUS", candidates: deterministic };
  if (scored.length === 1) return { confidence: "HIGH_CONFIDENCE_PROBABLE_DUPLICATE", candidates: scored };
  if (scored.length > 1) return { confidence: "AMBIGUOUS", candidates: scored };
  return { confidence: "NO_MATCH", candidates: [] };
}

async function postCreditCardPaymentPairToQbo({ bankTxn, pair, qbo, requestId }) {
  const amount = Math.abs(Number(pair.amount || bankTxn?.amount || 0));
  if (!Number.isFinite(amount) || amount === 0) throw new Error("invalid_amount");
  if (!pair?.checking_qbo_account_id || !pair?.credit_card_qbo_account_id) throw new Error("cc_payment_mapping_not_safe");
  const txnDate = pair.payment_date || getAccountingDateFromBankTransaction(bankTxn);
  const { note } = buildQboPostText(bankTxn, "CC payment", requestId);
  return createQboTransfer(qbo, {
    requestId,
    FromAccountRef: { value: String(pair.checking_qbo_account_id) },
    ToAccountRef: { value: String(pair.credit_card_qbo_account_id) },
    Amount: amount,
    TxnDate: txnDate,
    PrivateNote: note,
  });
}

async function handleCreditCardPaymentPairItem({ item, bank, mapping, timing, manual, confirmPostAnyway }) {
  const businessId = item.business_id;
  const txnId = item.transaction_id;
  const pair = await findExistingCreditCardPaymentPairForTransaction({ businessId, transactionId: txnId });
  if (!pair) throw new Error("cc_payment_pair_not_found");
  if (pair.status === "posted" && pair.qbo_txn_id) {
    await markCreditCardPaymentPairPosted({
      businessId,
      pair,
      qboTxnId: pair.qbo_txn_id,
      qboSyncToken: pair.qbo_sync_token || null,
      postedAt: pair.posted_at || getNowIso(),
    });
    return;
  }
  if (pair.status !== "confirmed" && pair.status !== "failed") {
    await markTransactionNonPostable(item, pair.match_confidence === "ambiguous" ? "cc_payment_pair_ambiguous" : "cc_payment_pair_requires_confirmation");
    return;
  }
  const requestId = pair.request_id || buildQboRequestId({ businessId, transactionId: pair.id, idempotencyKey: pair.idempotency_key || "" });
  const claim = await timePostingStage(timing, "posting_intent_ms", () =>
    claimCreditCardPaymentPairPosting({
      businessId,
      pair: { ...pair, request_id: requestId, idempotency_key: pair.idempotency_key || requestId },
    })
  );
  if (claim.alreadyPosted && claim.pair?.qbo_txn_id) {
    await markCreditCardPaymentPairPosted({
      businessId,
      pair: claim.pair,
      qboTxnId: claim.pair.qbo_txn_id,
      qboSyncToken: claim.pair.qbo_sync_token || null,
      postedAt: claim.pair.posted_at || getNowIso(),
    });
    return;
  }
  if (!claim.claimed) return;
  const claimedPair = claim.pair || { ...pair, request_id: requestId };
  const pairOwner=crypto.randomUUID();
  const pairLegIds=[claimedPair.checking_transaction_id,claimedPair.credit_card_transaction_id];
  const {data:pairLegs,error:pairLegError}=await supabase.from("bank_transactions").select("id,plaid_account_id,date,amount").eq("business_id",businessId).in("id",pairLegIds);
  if(pairLegError||pairLegs?.length!==2)throw new Error("pair_execution_identity_unavailable");
  for(const id of [...pairLegIds].sort()) {
    const {data:current,error:readError}=await supabase.from("transaction_categorizations").select("meta,updated_at,post_error").eq("business_id",businessId).eq("transaction_id",id).single();
    if(readError)throw readError;
    // Pair dispatch precedes ordinary lock acquisition. Claim both legs through
    // the existing narrow lock; never overwrite a concurrent posting owner.
    {
      const {data:locked,error:lockError}=await supabase.rpc("acquire_posting_lock",{p_business_id:businessId,p_transaction_id:id,p_now_iso:getNowIso(),p_lock_stale_seconds:600,p_idempotency_key:claimedPair.idempotency_key});
      if(lockError||locked!==true)throw new Error("pair_posting_lock_unavailable");
      const refreshed=await supabase.from("transaction_categorizations").select("meta,updated_at,post_error").eq("business_id",businessId).eq("transaction_id",id).single();
      if(refreshed.error)throw refreshed.error;
      Object.assign(current,refreshed.data);
    }
    if(id===txnId && current.meta?.posting_generation!==item.meta?.posting_generation)throw new Error("pair_posting_generation_changed");
    Object.assign(pairLegs.find(leg=>leg.id===id),postingLockContext(current.meta),{post_error:current.post_error ?? null});
    const {error:stampError}=await supabase.from("transaction_categorizations").update({meta:{...current.meta,posting_execution_owner:pairOwner,posting_execution_request_id:requestId}})
      .eq("business_id",businessId).eq("transaction_id",id).eq("updated_at",current.updated_at);
    if(stampError)throw stampError;
  }
  const pairContext={pair_id:claimedPair.id,owner:pairOwner,request_id:requestId,idempotency_key:claimedPair.idempotency_key,
    business_id:businessId,transaction_id:txnId,
    claimed_at:claimedPair.posting_started_at,lease_expires_at:claimedPair.lease_expires_at,realm_id:timing.context.realm_id,
    from_account_id:claimedPair.checking_qbo_account_id,to_account_id:claimedPair.credit_card_qbo_account_id,
    pair_amount:claimedPair.amount,pair_date:claimedPair.payment_date,legs:pairLegs,manual,env:qboEnvName};
  // Connection identity is captured before authentication and checked afresh at
  // each mutator, including the specialized two-leg transfer path.
  const {data:pairToken,error:pairTokenError}=await supabase.from("quickbooks_tokens").select("realm_id").eq("business_id",businessId).eq("qbo_env",qboEnvName).eq("status","active").eq("is_active",true).order("created_at",{ascending:false}).limit(1).maybeSingle();
  if(pairTokenError||!pairToken?.realm_id)throw new Error("qbo_connection_inactive");
  pairContext.realm_id=pairToken.realm_id;
  const checkPair=()=>assertPostingExecutionIntegrity({db:supabase,businessId,transactionId:txnId,env:qboEnvName,context:pairContext});
  await checkPair();
  let qbo = null;
  try {
    qbo = await timePostingStage(timing, "qbo_auth_ms", () => getQBOClient(businessId));
    qbo=guardQboWrites(qbo,checkPair);
    timing.context.oauth_refresh_observed = consumeQuickBooksRefreshMarker(businessId);
    if (!qbo) throw new Error("qbo_client_unavailable:no_active_token_row");

    if (confirmPostAnyway !== true) {
      timing.context.duplicate_preflight_ran = true;
      const transferCandidates = await timePostingStage(timing, "duplicate_preflight_ms", () => findQboTransactions(qbo, "Transfer", { date: claimedPair.payment_date || bank.date }));
      const duplicateCheck = classifyPreExistingQboTransferMatch({
        qboCandidates: transferCandidates,
        pair: claimedPair,
        requestId,
      });
      if (duplicateCheck.confidence === "DETERMINISTIC_EXISTING") {
        const match = duplicateCheck.candidates[0];
        await markCreditCardPaymentPairPosted({
          businessId,
          pair: claimedPair,
          qboTxnId: match.qbo_txn_id,
          postedAt: getNowIso(),
        });
        return;
      }
      if (duplicateCheck.confidence === "HIGH_CONFIDENCE_PROBABLE_DUPLICATE" || duplicateCheck.confidence === "AMBIGUOUS") {
        await markCreditCardPaymentPairFailed({ businessId, pair: claimedPair, message: "possible_qbo_duplicate" });
        await markTransactionNonPostable(item, "possible_qbo_duplicate");
        return;
      }
    }

    const result = await timePostingStage(timing, "qbo_create_ms", () =>
      postCreditCardPaymentPairToQbo({ item, bankTxn: bank, pair: claimedPair, qbo, requestId })
    ).catch(async (err) => {
      timing.context.failure_code = err?.message || "qbo_create_failed";
      await markCreditCardPaymentPairFailed({ businessId, pair: claimedPair, message: err?.message || "qbo_create_failed" });
      throw err;
    });
    if (!result?.id) throw new Error("qbo_post_missing_transaction_id");
    const postedIso = getNowIso();
    await insertPostAttempt({
      businessId,
      transactionId: txnId,
      status: "posted",
      qboTxnId: result.id,
      qboTxnType: "Transfer",
      postAfter: item?.post_after || null,
      payloadSummary: {
        ...summarizePayload(item, bank, mapping),
        cc_payment_pair_id: claimedPair.id,
        from_account_id: claimedPair.checking_qbo_account_id,
        to_account_id: claimedPair.credit_card_qbo_account_id,
      },
      responseSummary: {
        ...summarizeResponse({ ...result, type: "Transfer" }),
        posting_timing: summarizePostingTiming(timing),
      },
      attemptedAt: postedIso,
    });
    await markCreditCardPaymentPairPosted({
      businessId,
      pair: claimedPair,
      qboTxnId: result.id,
      qboSyncToken: result.syncToken || null,
      postedAt: postedIso,
    });
    logPostingTiming({ businessId, transactionId: txnId, qboTxnType: "Transfer", manual, timing, status: "posted" });
  } catch (err) {
    await markCreditCardPaymentPairFailed({ businessId, pair: claimedPair, message: err?.message || "cc_payment_pair_post_failed" });
    throw err;
  }
}

async function postBankOutflowPurchase(item, bankTxn, qbo, mappedAccountId, categoryAccountId, requestId) {
  await assertTransactionNotExcluded({ db: supabase, businessId: item.business_id, transactionId: item.transaction_id });
  const amount = Math.abs(Number(bankTxn.amount || 0));
  const txnDate = getAccountingDateFromBankTransaction(bankTxn);
  const { note, lineDescription } = buildQboPostText(bankTxn, "Bank transaction", requestId);
  const vendorRef = getQboEntityRef(bankTxn, "vendor");
  if (process.env.NODE_ENV !== "production") {
    console.info("[books-post] entity_ref", {
      txnId: item.transaction_id,
      qbo_entity_type: bankTxn.qbo_entity_type,
      qbo_entity_id: bankTxn.qbo_entity_id,
      attached_to: vendorRef ? "purchase" : "none",
    });
  }
  return createQboPurchase(qbo, {
    requestId,
    PaymentType: "Cash",
    AccountRef: { value: String(mappedAccountId) },
    TxnDate: txnDate,
    PrivateNote: note,
    ...(vendorRef ? { EntityRef: { value: vendorRef.value, type: "Vendor" } } : {}),
    Line: [
      {
        DetailType: "AccountBasedExpenseLineDetail",
        Amount: amount,
        Description: lineDescription,
        AccountBasedExpenseLineDetail: {
          AccountRef: { value: String(categoryAccountId) },
        },
      },
    ],
  });
}

async function postBankInflowDeposit(item, bankTxn, qbo, mappedAccountId, categoryAccountId, requestId) {
  const { note, lineDescription } = buildQboPostText(bankTxn, "Bank transaction", requestId);
  const customerRef = getQboEntityRef(bankTxn, "customer");
  if (process.env.NODE_ENV !== "production") {
    console.info("[books-post] entity_ref", {
      txnId: item.transaction_id,
      qbo_entity_type: bankTxn.qbo_entity_type,
      qbo_entity_id: bankTxn.qbo_entity_id,
      attached_to: customerRef ? "deposit" : "none",
    });
  }
  const buildPayload = (variant = "A") => compileCanonicalDepositPosting({
    bankTransaction: bankTxn,
    destinationAccount: { id: mappedAccountId, name: null },
    approvedLineAccount: { id: categoryAccountId, name: item.final_qbo_account_name, active: true },
    requestId,
    privateNote: note,
    lineDescription,
    customerRef,
    customerEntityVariant: variant,
  }).payload;

  const attempt = async (payload) => {
    await assertTransactionNotExcluded({ db: supabase, businessId: item.business_id, transactionId: item.transaction_id });
    return createQboDeposit(qbo, payload);
  };

  try {
    return await attempt(buildPayload("A"));
  } catch (err) {
    if (customerRef) {
      try {
        return await attempt(buildPayload("B"));
      } catch {
        throw err;
      }
    }
    throw err;
  }
}

async function postCreditCardOutflowCharge(item, bankTxn, qbo, mappedAccountId, categoryAccountId, requestId) {
  await assertTransactionNotExcluded({ db: supabase, businessId: item.business_id, transactionId: item.transaction_id });
  const { note, lineDescription } = buildQboPostText(bankTxn, "CC charge", requestId);
  const vendorRef = getQboEntityRef(bankTxn, "vendor");
  if (process.env.NODE_ENV !== "production") {
    console.info("[books-post] entity_ref", {
      txnId: item.transaction_id,
      qbo_entity_type: bankTxn.qbo_entity_type,
      qbo_entity_id: bankTxn.qbo_entity_id,
      attached_to: vendorRef ? "cc_charge" : "none",
    });
  }
  const compiled = compileCanonicalCreditCardChargePosting({
    bankTransaction: bankTxn,
    sourceCreditCardAccount: { id: mappedAccountId },
    approvedLineAccount: { id: categoryAccountId, name: item.final_qbo_account_name, active: true },
    requestId,
    privateNote: note,
    lineDescription,
    vendorRef,
  });
  return createQboPurchase(qbo, compiled.payload);
}

async function postCreditCardInflowCredit(item, bankTxn, qbo, mappedAccountId, categoryAccountId, requestId) {
  await assertTransactionNotExcluded({ db: supabase, businessId: item.business_id, transactionId: item.transaction_id });
  const amount = Math.abs(Number(bankTxn.amount || 0));
  const txnDate = getAccountingDateFromBankTransaction(bankTxn);
  const { note, lineDescription } = buildQboPostText(bankTxn, "CC refund", requestId);
  const vendorRef = getQboEntityRef(bankTxn, "vendor");
  const payload = buildCreditCardCreditPayload({
    requestId,
    amount,
    txnDate,
    sourceCreditCardAccountId: mappedAccountId,
    categoryAccountId,
    privateNote: note,
    lineDescription,
    vendorRef,
  });
  return createQboPurchase(qbo, payload);
}

async function markLoanPaymentSplitRequired(item, reason = "loan_payment_split_required") {
  await supabase
    .from("transaction_categorizations")
    .update({
      status: postingFailureStatus(item.status),
      post_after: null,
      post_error: reason,
      last_post_attempt_at: new Date().toISOString(),
      meta: {
        ...(item.meta || {}),
        taxonomy_type: "loan_payment",
        post_block_reason: reason,
        posting_in_progress: false,
        next_post_attempt_at: null,
        post_retry_count: null,
      },
    })
    .eq("business_id", item.business_id)
    .eq("transaction_id", item.transaction_id);
}

async function postLoanPaymentSplitPurchase(item, bankTxn, qbo, mapping, requestId) {
  const splitRow = await fetchConfirmedLoanPaymentSplit({
    db: supabase,
    businessId: item.business_id,
    transactionId: item.transaction_id,
  });
  if (!splitRow) {
    await markLoanPaymentSplitRequired(item, "loan_payment_split_required");
    return null;
  }
  const { note, lineDescription } = buildQboPostText(bankTxn, "Loan payment", requestId);
  const payload = buildLoanPaymentPurchasePayload({
    transaction: bankTxn,
    split: splitRowToExecutableSplit(splitRow),
    mapping,
    requestId,
    lineDescription,
    privateNote: note,
  });
  return createQboPurchase(qbo, payload);
}

async function markSplitTransactionRequired(item, reason = "split_transaction_required") {
  await supabase
    .from("transaction_categorizations")
    .update({
      status: postingFailureStatus(item.status),
      post_after: null,
      post_error: reason,
      last_post_attempt_at: new Date().toISOString(),
      meta: {
        ...(item.meta || {}),
        taxonomy_type: "split_transaction",
        post_block_reason: reason,
        posting_in_progress: false,
        next_post_attempt_at: null,
        post_retry_count: null,
      },
    })
    .eq("business_id", item.business_id)
    .eq("transaction_id", item.transaction_id);
}

async function postSplitTransactionPurchase(item, bankTxn, qbo, mapping, requestId) {
  const splitRow = await fetchConfirmedSplitTransaction({
    db: supabase,
    businessId: item.business_id,
    transactionId: item.transaction_id,
  });
  if (!splitRow) {
    await markSplitTransactionRequired(item, "split_transaction_required");
    return null;
  }
  const { note, lineDescription } = buildQboPostText(bankTxn, "Split transaction", requestId);
  const payload = buildSplitTransactionQboPayload({
    transaction: bankTxn,
    split: splitTransactionRowToExecutableSplit(splitRow),
    mapping,
    requestId,
    lineDescription,
    privateNote: note,
  });
  return createQboPurchase(qbo, payload);
}

async function postToQbo(item, bankTxn, qbo, mapping, requestId) {
  item = applySpecializedTypeAuthority(item);
  item = applyManualAccountAuthorityToPostingItem(item);
  if (!qbo) throw new Error("qbo_client_unavailable");
  if (!bankTxn) throw new Error("missing_bank_transaction");
  const mappedAccountId = mapping?.qbo_account_id || null;
  if (!mappedAccountId) throw new Error("missing_qbo_account_mapping");
  const categoryAccountId = item?.final_qbo_account_id || null;
  const mappedType = (mapping?.qbo_account_type || "").toLowerCase();
  const isBank = mappedType === "bank";
  const isCreditCard = mappedType === "creditcard" || mappedType === "credit_card" || mappedType === "credit card";
  const creditResolution = item?.meta?.credit_card_inflow_resolution?.resolution_type || null;
  const durableCcPaymentPair = Boolean(item?.meta?.cc_payment_pair_id);
  const looksCcMeta =
    creditResolution === "match_credit_card_payment" ||
    durableCcPaymentPair ||
    (!creditResolution && (
      item?.meta?.taxonomy_type === "cc_payment" ||
      item?.meta?.cc_payment_bank_qbo_account_id ||
      item?.meta?.cc_payment_cc_qbo_account_id ||
      item?.meta?.cc_payment_mapping_confidence
    ));

  if (looksCcMeta) {
    return postCcPaymentToQbo(item, bankTxn, qbo, mapping, requestId);
  }
  if (item?.meta?.taxonomy_type === "loan_payment") {
    return postLoanPaymentSplitPurchase(item, bankTxn, qbo, mapping, requestId);
  }
  if (item?.meta?.taxonomy_type === "split_transaction" || item?.meta?.split_transaction_status === "confirmed") {
    return postSplitTransactionPurchase(item, bankTxn, qbo, mapping, requestId);
  }
  if (taxonomyRequiresBookkeepingPostingReview(item) && !["merchant_refund", "credit_card_statement_credit"].includes(creditResolution)) {
    await supabase
      .from("transaction_categorizations")
      .update({
        status: postingFailureStatus(item.status),
        post_after: null,
        post_error: "taxonomy_requires_review",
        last_post_attempt_at: new Date().toISOString(),
        meta: {
          ...(item.meta || {}),
          post_block_reason: "taxonomy_requires_review",
          posting_in_progress: false,
          next_post_attempt_at: null,
          post_retry_count: null,
        },
      })
      .eq("business_id", item.business_id)
      .eq("transaction_id", item.transaction_id);
    return null;
  }
  if (!categoryAccountId) throw new Error("missing_final_account");
  item.meta = clearResolvedPostingTaxonomyMeta(item.meta || {});

  const amount = Number(bankTxn.amount || 0);
  if (!Number.isFinite(amount) || amount === 0) {
    throw new Error("invalid_amount");
  }

  // Direction first, fallback to sign
  const dir = (bankTxn.direction || "").toUpperCase();
  const signed = Number(bankTxn.signed_amount);
  const sign = Number.isFinite(signed) ? signed : amount;
  const isOutflow = dir === "OUTFLOW" ? true : dir === "INFLOW" ? false : sign < 0;

  if (!isBank && !isCreditCard) {
    await supabase
      .from("transaction_categorizations")
      .update({
        status: postingFailureStatus(item.status),
        post_after: null,
        post_error: "invalid_qbo_account_mapping_type",
        last_post_attempt_at: new Date().toISOString(),
        meta: {
          ...(item.meta || {}),
          post_block_reason: "invalid_qbo_account_mapping_type",
          posting_in_progress: false,
          next_post_attempt_at: null,
          post_retry_count: null,
        },
      })
      .eq("business_id", item.business_id)
      .eq("transaction_id", item.transaction_id);
    return null;
  }

  if (isCreditCard && !isOutflow && !["merchant_refund", "credit_card_statement_credit"].includes(creditResolution)) {
    await supabase
      .from("transaction_categorizations")
      .update({
        status: postingFailureStatus(item.status),
        post_after: null,
        post_error: "credit_card_inflow_requires_review",
        last_post_attempt_at: new Date().toISOString(),
        meta: {
          ...(item.meta || {}),
          post_block_reason: "credit_card_inflow_requires_review",
          posting_in_progress: false,
          next_post_attempt_at: null,
          post_retry_count: null,
        },
      })
      .eq("business_id", item.business_id)
      .eq("transaction_id", item.transaction_id);
    return null;
  }

  if (isBank && isOutflow) {
    return postBankOutflowPurchase(item, bankTxn, qbo, mappedAccountId, categoryAccountId, requestId);
  }
  if (isBank && !isOutflow) {
    return postBankInflowDeposit(item, bankTxn, qbo, mappedAccountId, categoryAccountId, requestId);
  }
  if (isCreditCard && isOutflow) {
    return postCreditCardOutflowCharge(item, bankTxn, qbo, mappedAccountId, categoryAccountId, requestId);
  }
  if (isCreditCard && !isOutflow) {
    return postCreditCardInflowCredit(item, bankTxn, qbo, mappedAccountId, categoryAccountId, requestId);
  }

  throw new Error("invalid_qbo_account_mapping_type");
}

export async function handleItem(item, options = {}) {
  const businessId = item.business_id;
  const txnId = item.transaction_id;
  const manual = options?.manual === true;
  const manualDuplicateOverride = manual && options?.manualDuplicateOverride ? options.manualDuplicateOverride : null;
  const confirmPostAnyway = options?.confirmPostAnyway === true;
  const duplicateChallengeIdValue = options?.duplicateChallengeId || null;
  const operationId = options?.operationId || null;
  const childOperationId = options?.childOperationId || null;
  const onProviderWriteStarted = typeof options?.onProviderWriteStarted === "function" ? options.onProviderWriteStarted : null;
  const createNewIncomeOverride = options?.createNewIncomeOverride === true || hasFinalCategorizeAsNewResolution(item);
  const duplicatePostAnyway = Boolean(
    manual && confirmPostAnyway && duplicateChallengeIdValue &&
    item?.meta?.possible_qbo_duplicate === true &&
    item?.meta?.qbo_duplicate_challenge_id === duplicateChallengeIdValue &&
    Date.parse(item?.meta?.qbo_duplicate_challenge_expires_at || "") > Date.now()
  );
  const timing = createPostingTiming();
  timing.context.operation_id = operationId;
  timing.context.child_operation_id = childOperationId;
  let intentQboTxnTypeForLog = null;

  await assertTransactionNotExcluded({ db: supabase, businessId, transactionId: txnId });

  if (item.status === "posted" || item.qbo_txn_id) {
    return;
  }
  if (!manual) {
    const autoPostEnabled = await getAutoPostToQuickBooks(supabase, businessId);
    if (!autoPostEnabled) {
      if (process.env.NODE_ENV !== "production") {
        log.info("[books-post] auto-post disabled; skipping transaction", { businessId, txnId });
      }
      return;
    }
  }
  const nextAttempt = item?.meta?.next_post_attempt_at ? Date.parse(item.meta.next_post_attempt_at) : null;
  if (!manual && nextAttempt && nextAttempt > Date.now()) {
    return;
  }

  const bankTxns = await fetchBankTransactions([txnId], businessId);
  const bank = bankTxns[txnId] ? statementPendingWorkflowRow(bankTxns[txnId]) : null;
  if (!bank) {
    throw new Error("missing_bank_transaction");
  }
  const quickBooksPayments = detectQuickBooksPaymentsProtectedWorkflow(bank);
  if (quickBooksPayments && !hasExplicitNewTransactionChoice(item)) {
    if (hasAuthoritativeQuickBooksMatch(item)) return { ok: true, outcome: "already_matched" };
    await supabase
      .from("transaction_categorizations")
      .update({
        status: "needs_review",
        post_after: null,
        post_error: null,
        meta: quickBooksPaymentsProtectedMeta(item.meta || {}, quickBooksPayments),
        updated_at: getNowIso(),
      })
      .eq("business_id", businessId)
      .eq("transaction_id", txnId)
      .in("status", ["needs_review", "uncategorized", "approved", "auto_approved", "failed", "handled"]);
    return { ok: true, outcome: "match_required", reason: "quickbooks_payments_match_required" };
  }
  if (bank.pending === true) {
    await markTransactionNonPostable(item, "pending_transaction_not_postable");
    return;
  }
  if (bank.accounting_review_required === true) {
    await markTransactionNonPostable(item, "plaid_accounting_review_required");
    return;
  }
  if (item.posting_hold_batch_id) {
    const { data: recoveryBatch, error: recoveryBatchError } = await supabase
      .from("plaid_recovery_batches")
      .select("id,posting_hold,status")
      .eq("business_id", businessId)
      .eq("id", item.posting_hold_batch_id)
      .maybeSingle();
    if (recoveryBatchError) throw recoveryBatchError;
    if (!recoveryBatch || recoveryBatch.posting_hold !== false) {
      await markTransactionNonPostable(item, "plaid_recovery_posting_hold");
      return;
    }
  }
  let accountingDate = null;
  try {
    accountingDate = getAccountingDateFromBankTransaction(bank);
  } catch {
    await markTransactionNonPostable(item, "missing_plaid_posted_date");
    return;
  }
  const bookkeepingStartDate = await getBookkeepingStartDate(supabase, businessId);
  if (!isTransactionInActiveBookkeepingScope(bank, bookkeepingStartDate)) {
    await insertPostAttempt({
      businessId,
      transactionId: txnId,
      status: "skipped",
      errorMessage: "transaction_before_bookkeeping_start_date",
      retryCount: Number(item?.meta?.post_retry_count || 0) || null,
      postAfter: item?.post_after || null,
      payloadSummary: summarizePayload(item, bank, null),
      responseSummary: {
        reason: "transaction_before_bookkeeping_start_date",
        bookkeeping_start_date: bookkeepingStartDate,
      },
    });
    await supabase
      .from("transaction_categorizations")
      .update({
        status: "ignored",
        post_after: null,
        post_error: "transaction_before_bookkeeping_start_date",
        last_post_attempt_at: new Date().toISOString(),
        meta: {
          ...(item.meta || {}),
          post_block_reason: "transaction_before_bookkeeping_start_date",
          bookkeeping_start_date: bookkeepingStartDate,
          posting_in_progress: false,
          next_post_attempt_at: null,
          post_retry_count: null,
        },
      })
      .eq("business_id", businessId)
      .eq("transaction_id", txnId);
    return;
  }

  const mapping = await timePostingStage(timing, "source_mapping_ms", () => getQboAccountForPlaidAccount(businessId, bank?.plaid_account_id));
  if (!mapping) {
    await insertPostAttempt({
      businessId,
      transactionId: txnId,
      status: "skipped",
      errorMessage: "missing_qbo_account_mapping",
      retryCount: Number(item?.meta?.post_retry_count || 0) || null,
      postAfter: item?.post_after || null,
      payloadSummary: summarizePayload(item, bank, null),
      responseSummary: { reason: "plaid_account_unmapped" },
    });
    const meta = {
      ...(item.meta || {}),
      post_block_reason: "plaid_account_unmapped",
      next_post_attempt_at: null,
      post_retry_count: null,
    };
    await supabase
      .from("transaction_categorizations")
      .update({
        post_error: "missing_qbo_account_mapping",
        last_post_attempt_at: new Date().toISOString(),
        meta,
      })
      .eq("business_id", businessId)
      .eq("transaction_id", txnId);
    return;
  }

  const mappedType = String(mapping?.qbo_account_type || "").replace(/[\s_-]+/g, "").toLowerCase();
  const isUnresolvedCreditCardInflow = mappedType === "creditcard" && isInflowLike(bank) &&
    !["merchant_refund", "match_credit_card_payment", "credit_card_statement_credit"].includes(item?.meta?.credit_card_inflow_resolution?.resolution_type);
  if (isUnresolvedCreditCardInflow) {
    log.info("[books-post] credit type required before QBO write", {
      businessId,
      transactionId: txnId,
      manual,
      qboWriteStarted: false,
      selectedAccountPreserved: Boolean(item.final_qbo_account_id),
      reason: "credit_card_inflow_resolution_required",
    });
    if (!manual) {
      await supabase.from("transaction_categorizations").update({
        status: "needs_review",
        post_after: null,
        post_error: null,
        meta: { ...(item.meta || {}), post_block_reason: "credit_card_inflow_resolution_required", posting_in_progress: false },
      }).eq("business_id", businessId).eq("transaction_id", txnId);
      return;
    }
    return {
      ok: true,
      outcome: "confirmation_required",
      reason: "credit_card_inflow_resolution_required",
      message: "Tell Bizzi whether this credit is a refund, card payment, or statement credit before posting.",
      available_resolution_actions: ["merchant_refund", "match_credit_card_payment", "credit_card_statement_credit", "credit_card_credit_other"],
      transaction: {
        id: txnId,
        date: getAccountingDateFromBankTransaction(bank),
        amount: Number(bank?.amount || 0),
        display_name: buildQboDisplayName(bank, "Credit-card credit"),
        source_account_name: mapping?.qbo_account_name || "Credit-card account",
        destination_account_id: item.final_qbo_account_id || null,
        destination_account_name: item.final_qbo_account_name || null,
      },
    };
  }

  if (item?.meta?.taxonomy_type === "cc_payment" && item?.meta?.cc_payment_pair_id) {
    await handleCreditCardPaymentPairItem({ item, bank, mapping, timing, manual, confirmPostAnyway });
    return;
  }

  if (item?.meta?.taxonomy_type === "loan_payment") {
    const confirmedSplit = await fetchConfirmedLoanPaymentSplit({
      db: supabase,
      businessId,
      transactionId: txnId,
    });
    if (!confirmedSplit) {
      await markLoanPaymentSplitRequired(item, "loan_payment_split_required");
      await insertPostAttempt({
        businessId,
        transactionId: txnId,
        status: "skipped",
        errorMessage: "loan_payment_split_required",
        retryCount: Number(item?.meta?.post_retry_count || 0) || null,
        postAfter: item?.post_after || null,
        payloadSummary: summarizePayload(item, bank, mapping),
        responseSummary: { reason: "loan_payment_split_required" },
      });
      return;
    }
  }

  let compiledFinancialPayload = null;
  if (["", "split_transaction"].includes(String(item.meta?.taxonomy_type || ""))) {
    const eligibility = await canonicalPostingEligibility({ db: supabase, businessId, transactionId: txnId, env: qboEnvName, phase: "worker" });
    if (eligibility.reason) {
      if (eligibility.reason === "existing_schedule_binding_required") {
        // Preserve the exact legacy schedule for the existing authenticated
        // validation/binding workflow; do not claim an intent or call QBO.
        log.info("[books-post] legacy split binding required", { businessId, transactionId: txnId });
        return { ok: false, outcome: "binding_required", reason: eligibility.reason };
      }
      await markTransactionNonPostable(item, eligibility.reason);
      return;
    }
    compiledFinancialPayload = eligibility.payload;
  }

  const idempotencyKey = buildPostIdempotencyKey({
    businessId,
    transactionId: txnId,
    plaidTransactionId: bank?.plaid_transaction_id,
    finalAccountId: item.final_qbo_account_id,
    amount: bank.amount,
    date: accountingDate,
  });
  item.meta = { ...(item.meta || {}), post_idempotency_key: idempotencyKey };

  const { data: dupRow, error: dupErr } = await supabase
    .from("transaction_categorizations")
    .select("transaction_id,qbo_txn_id,qbo_txn_type,posted_at")
    .eq("business_id", businessId)
    .not("qbo_txn_id", "is", null)
    .filter("meta->>post_idempotency_key", "eq", idempotencyKey)
    .limit(1)
    .maybeSingle();
  if (dupErr) {
    console.warn("[books-post] idempotency lookup failed", dupErr?.message || dupErr);
  } else if (dupRow?.qbo_txn_id) {
    const postedIso = dupRow.posted_at || new Date().toISOString();
    await insertPostAttempt({
      businessId,
      transactionId: txnId,
      status: "skipped",
      qboTxnId: dupRow.qbo_txn_id || null,
      qboTxnType: dupRow.qbo_txn_type || null,
      retryCount: Number(item?.meta?.post_retry_count || 0) || null,
      postAfter: item?.post_after || null,
      payloadSummary: summarizePayload(item, bank, mapping),
      responseSummary: {
        reason: "duplicate_prevented_via_idempotency_key",
        existing_transaction_id: dupRow.transaction_id || null,
      },
      attemptedAt: postedIso,
    });
    await supabase
      .from("transaction_categorizations")
      .update({
        status: "posted",
        qbo_txn_id: dupRow.qbo_txn_id,
        qbo_txn_type: dupRow.qbo_txn_type || null,
        posted_at: postedIso,
        reconciled_at: postedIso,
        post_error: null,
        post_after: null,
        last_post_attempt_at: postedIso,
        meta: {
          ...(item.meta || {}),
          posting_in_progress: false,
          post_duplicate_prevented: true,
        },
      })
      .eq("business_id", businessId)
      .eq("transaction_id", txnId);
    if (process.env.NODE_ENV !== "production") {
      log.info("[books-post] duplicate prevented via idempotency key", { txnId, qbo_txn_id: dupRow.qbo_txn_id });
    }
    return;
  }

  const nowIso = new Date().toISOString();
  // NOTE: acquire_posting_lock is a Postgres FUNCTION (Supabase RPC), not a table.
  const { data: locked, error: lockErr } = await timePostingStage(timing, "lock_ms", () => supabase.rpc("acquire_posting_lock", {
    p_business_id: businessId,
    p_transaction_id: txnId,
    p_now_iso: nowIso,
    p_lock_stale_seconds: 600,
    p_idempotency_key: idempotencyKey,
  }));
  if (lockErr) {
    console.error("[books-post] acquire_posting_lock rpc failed", lockErr?.message || lockErr);
    throw new Error(`acquire_posting_lock_rpc_failed:${lockErr?.message || lockErr?.code || "unknown"}`);
  }
  if (locked !== true) return;

  const { data: metaRow, error: metaErr } = await supabase
    .from("transaction_categorizations")
    .select("status,post_after,qbo_txn_id,posted_at,meta,decided_by")
    .eq("business_id", businessId)
    .eq("transaction_id", txnId)
    .maybeSingle();
  if (metaErr) {
    console.warn("[books-post] failed to refresh meta after lock", metaErr?.message || metaErr);
    return;
  } else if (
    !metaRow ||
    !["approved", "auto_approved", "failed"].includes(String(metaRow.status || "").toLowerCase()) ||
    metaRow.qbo_txn_id ||
    metaRow.posted_at ||
    metaRow?.meta?.posting_cancelled_at
  ) {
    // Undo/reclassification may win the race after this job was queued. The
    // authoritative row must still be eligible after acquiring the lease.
    return;
  } else if (metaRow?.meta) {
    item.meta = { ...metaRow.meta, post_idempotency_key: idempotencyKey };
    item.decided_by = metaRow.decided_by || item.decided_by || null;
  }

  await supabase
    .from("transaction_categorizations")
    .update({
      meta: {
        ...(item.meta || {}),
        post_idempotency_key: idempotencyKey,
        posting_in_progress: true,
        manual_post: manual === true,
        ...(hasAuthorizedMonthlyReviewApproval(item) ? { manual_approval_state: "qbo_posting" } : {}),
      },
      last_post_attempt_at: nowIso,
    })
    .eq("business_id", businessId)
    .eq("transaction_id", txnId);
  item.meta = {
    ...(item.meta || {}),
    post_idempotency_key: idempotencyKey,
    posting_in_progress: true,
    manual_post: manual === true,
    ...(hasAuthorizedMonthlyReviewApproval(item) ? { manual_approval_state: "qbo_posting" } : {}),
  };
  item = applyManualAccountAuthorityToPostingItem(item);

  const qboTxnType = resolveQboTxnType(item, bank, mapping);
  if (!qboTxnType) {
    await postToQbo(item, bank, { purchase: {}, deposit: {} }, mapping, null).catch(() => null);
    await supabase
      .from("transaction_categorizations")
      .update({
        meta: { ...(item.meta || {}), posting_in_progress: false },
      })
      .eq("business_id", businessId)
      .eq("transaction_id", txnId);
    return;
  }

  if (!manual && (qboTxnType === "Deposit" || detectProcessorSettlementActivity(bank)?.kind === "fee") && !createNewIncomeOverride) {
    const depositGuard = await timePostingStage(timing, "incoming_deposit_match_guard_ms", () =>
      evaluateIncomingDepositPostingGuard({ businessId, bankTransactionId: txnId, actorRole: manual ? "manual_post" : "auto_post" })
    );
    if (!depositGuard.allowed) {
      const blockCode = depositGuard.reason || "incoming_deposit_match_required";
      await insertPostAttempt({
        businessId,
        transactionId: txnId,
        status: "skipped",
        errorMessage: blockCode,
        retryCount: Number(item?.meta?.post_retry_count || 0) || null,
        postAfter: item?.post_after || null,
        payloadSummary: summarizePayload(item, bank, mapping),
        responseSummary: {
          reason: depositGuard.reason || "incoming_deposit_match_required",
          incoming_deposit_match_status: depositGuard.result?.status || null,
          confidence_tier: depositGuard.result?.confidence_tier || null,
          reason_codes: depositGuard.result?.reason_codes || [],
        },
      });
      logPostingTiming({
        businessId,
        transactionId: txnId,
        qboTxnType,
        manual,
        timing,
        status: "blocked",
        failureCode: depositGuard.reason || "incoming_deposit_match_required",
      });
      await supabase
        .from("transaction_categorizations")
        .update({
          post_after: null,
          post_error: null,
          meta: {
            ...(item.meta || {}),
            posting_in_progress: false,
            post_block_reason: blockCode,
            next_post_attempt_at: null,
          },
        })
        .eq("business_id", businessId)
        .eq("transaction_id", txnId);
      return;
    }
  }

  const tokenRow = await timePostingStage(timing, "qbo_auth_ms", () => getLatestQuickBooksTokenRow(businessId));
  const realmId = tokenRow?.realm_id || null;
  if (!realmId) {
    throw new Error("qbo_client_unavailable:no_active_token_row");
  }

  const existingIntent = await timePostingStage(timing, "posting_intent_ms", () => fetchExistingQboPostingIntent(businessId, txnId));
  if (existingIntent?.status === "posted" && existingIntent?.qbo_txn_id) {
    const postedIso = existingIntent.posted_at || getNowIso();
    await supabase
      .from("transaction_categorizations")
      .update({
        status: "posted",
        qbo_txn_id: existingIntent.qbo_txn_id,
        qbo_txn_type: existingIntent.qbo_txn_type || qboTxnType,
        posted_at: postedIso,
        reconciled_at: postedIso,
        post_error: null,
        post_after: null,
        last_post_attempt_at: postedIso,
        meta: {
          ...(item.meta || {}),
          posting_in_progress: false,
          post_retry_count: null,
          next_post_attempt_at: null,
          qbo_request_id: existingIntent.request_id || null,
        },
      })
      .eq("business_id", businessId)
      .eq("transaction_id", txnId);
    return;
  }
  if (existingIntent?.realm_id && existingIntent.realm_id !== realmId) {
    throw new Error("qbo_posting_realm_mismatch");
  }
  const requestId = existingIntent?.request_id || buildQboRequestId({ businessId, transactionId: txnId, idempotencyKey });
  const intentIdempotencyKey = existingIntent?.idempotency_key || idempotencyKey;
  const intentQboTxnType = existingIntent?.qbo_txn_type || qboTxnType;
  intentQboTxnTypeForLog = intentQboTxnType;
  const payloadSummary = summarizePayload(item, bank, mapping);
  const claim = await timePostingStage(timing, "posting_intent_ms", () => claimQboPostingIntent({
    businessId,
    transactionId: txnId,
    realmId,
    qboTxnType: intentQboTxnType,
    requestId,
    idempotencyKey: intentIdempotencyKey,
    payloadSummary,
  }));
  if (claim.alreadyPosted && claim.intent?.qbo_txn_id) {
    const postedIso = claim.intent.posted_at || getNowIso();
    await supabase
      .from("transaction_categorizations")
      .update({
        status: "posted",
        qbo_txn_id: claim.intent.qbo_txn_id,
        qbo_txn_type: claim.intent.qbo_txn_type || qboTxnType,
        posted_at: postedIso,
        reconciled_at: postedIso,
        post_error: null,
        post_after: null,
        last_post_attempt_at: postedIso,
        meta: {
          ...(item.meta || {}),
          posting_in_progress: false,
          post_retry_count: null,
          next_post_attempt_at: null,
          qbo_request_id: claim.intent.request_id || requestId,
        },
      })
      .eq("business_id", businessId)
      .eq("transaction_id", txnId);
    return;
  }
  if (!claim.claimed) {
    await supabase
      .from("transaction_categorizations")
      .update({
        meta: { ...(item.meta || {}), posting_in_progress: false, qbo_posting_deferred: true },
      })
      .eq("business_id", businessId)
      .eq("transaction_id", txnId);
    return;
  }

  const executionOwner=crypto.randomUUID();
  const executionContext={owner:executionOwner,request_id:requestId,idempotency_key:intentIdempotencyKey,
    business_id:businessId,transaction_id:txnId,env:qboEnvName,...postingLockContext(item.meta),
    claimed_at:claim.intent?.processing_started_at,lease_expires_at:claim.intent?.lease_expires_at,realm_id:realmId,
    final_account_id:item.final_qbo_account_id,source_account_id:mapping.qbo_account_id,plaid_account_id:bank.plaid_account_id,
    date:bank.date,amount:bank.amount,manual,post_error:item.post_error ?? null};
  const {data:executionRow,error:executionReadError}=await supabase.from("transaction_categorizations").select("meta,updated_at").eq("business_id",businessId).eq("transaction_id",txnId).single();
  if(executionReadError)throw executionReadError;
  const executionMeta={...executionRow.meta,posting_execution_owner:executionOwner,posting_execution_request_id:requestId};
  const {error:ownerError}=await supabase.from("transaction_categorizations").update({meta:executionMeta})
    .eq("business_id",businessId).eq("transaction_id",txnId).eq("updated_at",executionRow.updated_at).eq("meta->>post_idempotency_key",idempotencyKey);
  if(ownerError)throw ownerError;
  item.meta=executionMeta;
  const checkExecution=async (operation) => {
    if (compiledFinancialPayload && operation?.payload?.Line) {
      assertCompiledPostingShape(compiledFinancialPayload, operation.payload);
    }
    await assertPostingExecutionIntegrity({db:supabase,businessId,transactionId:txnId,env:qboEnvName,context:executionContext});
  };
  // Check before authentication/provider workflows, then before EVERY financial
  // mutator (including vendor creation) using the same current-state guard.
  await checkInitialPostingExecution({db:supabase,businessId,transactionId:txnId,env:qboEnvName,context:executionContext,check:checkExecution});
  let qbo = null;
  try {
    qbo = await timePostingStage(timing, "qbo_auth_ms", () => getQBOClient(businessId));
    qbo=guardQboWrites(qbo,checkExecution);
    timing.context.oauth_refresh_observed = consumeQuickBooksRefreshMarker(businessId);
  } catch (err) {
    const underlyingMessage = err?.message || "qbo_client_unavailable";
    const e = new Error(underlyingMessage === "qbo_client_unavailable" ? underlyingMessage : `qbo_client_unavailable:${underlyingMessage}`);
    e.meta = err;
    throw e;
  }
  if (!qbo) {
    throw new Error("qbo_client_unavailable:no_active_token_row");
  }

  // A validated per-transaction challenge is the completed duplicate preflight.
  // Re-running discovery here is both expensive and can return a different
  // candidate set after the user has already reviewed the original evidence.
  let structuredManualCheckCompleted = duplicatePostAnyway;
  if (manual && !duplicatePostAnyway && (intentQboTxnType === "Deposit" || detectProcessorSettlementActivity(bank)?.kind === "fee") && !createNewIncomeOverride) {
    const overrideContext = {
      business_id: businessId,
      transaction_id: txnId,
      accounting_date: getAccountingDateFromBankTransaction(bank),
      amount_cents: cents(bank.amount),
      direction: bank.direction || (Number(bank.amount) < 0 ? "outflow" : "inflow"),
      plaid_account_id: bank.plaid_account_id || null,
      source_qbo_account_id: mapping?.qbo_account_id || null,
      destination_qbo_account_id: item.final_qbo_account_id || null,
      qbo_txn_type: intentQboTxnType,
    };
    const contextHash = hashManualPostOverrideContext(overrideContext);
    if (manualDuplicateOverride) {
      if (manualDuplicateOverride.context_hash !== contextHash) {
        const err = new Error("manual_post_override_context_changed");
        err.status = 409;
        throw err;
      }
      await insertPostAttempt({
        businessId,
        transactionId: txnId,
        status: "override_authorized",
        payloadSummary,
        responseSummary: {
          audit_event: "manual_duplicate_check_override_authorized",
          authorized_by: manualDuplicateOverride.user_id,
          duplicate_check_status: manualDuplicateOverride.check_status,
          duplicate_check_searches: manualDuplicateOverride.check_result?.searches || [],
          request_id: requestId,
        },
      });
      structuredManualCheckCompleted = true;
    } else {
      const duplicateCheck = await timePostingStage(timing, "duplicate_preflight_ms", () =>
        runStructuredManualDuplicateCheck({
          qbo,
          qboTxnType: intentQboTxnType,
          bankTxn: bank,
          mapping: {
            ...mapping,
            destination_qbo_account_id: item.final_qbo_account_id || null,
            destination_qbo_account_name: item.final_qbo_account_name || null,
          },
          requestId,
          telemetry: { operationId, childOperationId, transactionId: txnId, qboRequestId: requestId },
        })
      );
      if (duplicateCheck.status === "completed_match_found" || duplicateCheck.status === "completed_possible_match") {
        const deterministicMatch = duplicateCheck.candidates.some((candidate) => candidate.deterministic === true);
        if (!deterministicMatch) {
          return recordManualFuzzyDuplicateChallenge({
            item,
            bankTxn: bank,
            requestId,
            confidence: duplicateCheck.status === "completed_match_found" ? "HIGH_CONFIDENCE_PROBABLE_DUPLICATE" : "AMBIGUOUS",
            candidates: duplicateCheck.candidates,
          });
        }
        await markPossibleQboDuplicate({
          item,
          requestId,
          confidence: duplicateCheck.status === "completed_match_found" ? "HIGH_CONFIDENCE_PROBABLE_DUPLICATE" : "AMBIGUOUS",
          candidates: duplicateCheck.candidates,
          errorCode: duplicateCheck.status === "completed_match_found" ? "existing_qbo_match_found" : "possible_qbo_duplicate",
          reviewMessage: "QuickBooks may already contain this transaction.",
          reviewActions: ["link_existing_quickbooks_transaction", "post_anyway"],
        });
        return;
      }
      if (duplicateCheck.status !== "completed_no_match") {
        const err = new Error("match_check_unavailable");
        err.status = 409;
        err.duplicate_check_result = duplicateCheck;
        err.manual_override_context_hash = contextHash;
        throw err;
      }
      structuredManualCheckCompleted = true;
    }
  }

  if (!structuredManualCheckCompleted) {
    timing.context.duplicate_preflight_ran = true;
    const qboCandidates = await timePostingStage(timing, "duplicate_preflight_ms", () => findQboTransactions(qbo, intentQboTxnType, bank, {
      operationId,
      childOperationId,
      transactionId: txnId,
      qboRequestId: requestId,
    }));
    // Intuit returns raw Purchase objects here (Id/TxnDate/AccountRef), while
    // the durable v3 decision stores canonical candidate identities
    // (qbo_txn_id/qbo_txn_type). Score first, then apply the saved decision.
    // Filtering the raw objects cannot match Id 1949 and recreates a challenge
    // that the accountant already resolved.
    const discoveredCheck = classifyPreExistingQboMatch({
      qboCandidates,
      bankTxn: bank,
      mapping: {
        ...mapping,
        destination_qbo_account_id: item.final_qbo_account_id || null,
        destination_qbo_account_name: item.final_qbo_account_name || null,
      },
      qboTxnType: intentQboTxnType,
      requestId,
    });
    if (item.meta?.duplicate_override_decision?.decision_version === 5 && discoveredCheck.candidates.length) {
      const { data: owners, error: ownersError } = await supabase.from("qbo_posted_transactions")
        .select("qbo_txn_id,transaction_id").eq("business_id", item.business_id).eq("qbo_env", qboEnvName).eq("status", "posted")
        .in("qbo_txn_id", discoveredCheck.candidates.map(candidate => candidate.qbo_txn_id));
      if (ownersError) throw Object.assign(new Error("duplicate_owner_recheck_unavailable"), { qbo_write_may_have_occurred: false });
      for (const candidate of discoveredCheck.candidates) {
        const reviewed = item.meta.duplicate_override_decision.reviewed_candidates.find(x => x.qbo_txn_id === candidate.qbo_txn_id);
        const currentOwners = (owners || []).filter(x => x.qbo_txn_id === candidate.qbo_txn_id);
        candidate.review_owner_changed = Boolean(reviewed && (currentOwners.length !== 1 || currentOwners[0].transaction_id !== reviewed.conflict_transaction_id));
      }
    }
    const candidatesForCheck = item.meta?.duplicate_override_decision?.decision_version >= 4 && discoveredCheck.confidence === "DETERMINISTIC_EXISTING"
      ? discoveredCheck.candidates
      : excludeReviewedInformationalDuplicateCandidates({ ...item, date: bank.date, amount: bank.amount, direction: bank.direction, plaid_account_id: bank.plaid_account_id }, discoveredCheck.candidates, { manual });
    if (discoveredCheck.candidates.length > 0 && candidatesForCheck.length === 0) {
      structuredManualCheckCompleted = true;
      timing.context.reviewed_soft_duplicate_candidate_ignored = true;
    }
    const duplicateCheck = candidatesForCheck.length === discoveredCheck.candidates.length
      ? discoveredCheck
      : classifyScoredQboCandidates(candidatesForCheck);
    if (duplicateCheck.confidence === "DETERMINISTIC_EXISTING") {
      const match = duplicateCheck.candidates[0];
      if (manual) {
        await markPossibleQboDuplicate({
          item,
          requestId,
          confidence: duplicateCheck.confidence,
          candidates: duplicateCheck.candidates,
          errorCode: "existing_qbo_match_found",
          reviewMessage: "An existing QuickBooks transaction matches this item.",
          reviewActions: ["link_existing_quickbooks_transaction"],
        });
        return;
      }
      const linkedResult = {
        id: match.qbo_txn_id,
        type: match.qbo_txn_type || intentQboTxnType,
        raw: match.raw || null,
      };
      const responseSummary = {
        ...summarizeResponse(linkedResult),
        duplicate_detection_confidence: duplicateCheck.confidence,
        linked_existing_qbo_transaction: true,
      };
      const postedIso = await recordQboExistingLink({
        businessId,
        transactionId: txnId,
        requestId,
        result: linkedResult,
        payloadSummary,
        responseSummary,
      });
      await supabase
        .from("transaction_categorizations")
        .update({
          status: "posted",
          qbo_txn_id: linkedResult.id,
          qbo_txn_type: linkedResult.type,
          posted_at: postedIso,
          reconciled_at: postedIso,
          post_error: null,
          post_after: null,
          last_post_attempt_at: postedIso,
          meta: {
            ...(item.meta || {}),
            posting_in_progress: false,
            post_retry_count: null,
            next_post_attempt_at: null,
            qbo_request_id: requestId,
            linked_existing_qbo_transaction: true,
            qbo_duplicate_detection_confidence: duplicateCheck.confidence,
          },
        })
        .eq("business_id", businessId)
        .eq("transaction_id", txnId);
      if (item?.meta?.taxonomy_type === "loan_payment") {
        await markLoanPaymentSplitPosted({
          db: supabase,
          businessId,
          transactionId: txnId,
          qboTxnId: linkedResult.id,
          postedAt: postedIso,
          actorType: manual === true ? "user" : "system",
        });
      }
      if (item?.meta?.taxonomy_type === "split_transaction" || item?.meta?.split_transaction_status === "confirmed") {
        await markSplitTransactionPosted({
          db: supabase,
          businessId,
          transactionId: txnId,
          qboTxnId: linkedResult.id,
          postedAt: postedIso,
        });
      }
      return;
    }
    const advisoryDuplicateSimilarity = !manual && isAdvisoryDuplicateSimilarity({
      confidence: duplicateCheck.confidence,
      candidates: duplicateCheck.candidates,
      bankTransaction: bank,
      categorization: item,
      sourceMapping: mapping,
      qboTxnType: intentQboTxnType,
    });
    if (advisoryDuplicateSimilarity) {
      timing.context.duplicate_similarity_advisory = true;
      timing.context.duplicate_similarity_confidence = duplicateCheck.confidence;
      timing.context.duplicate_similarity_candidate_count = duplicateCheck.candidates.length;
    }
    if (!duplicatePostAnyway && (
      duplicateCheck.confidence === "HIGH_CONFIDENCE_PROBABLE_DUPLICATE" ||
      duplicateCheck.confidence === "LOW_CONFIDENCE_FUZZY" ||
      duplicateCheck.confidence === "AMBIGUOUS"
    ) && !advisoryDuplicateSimilarity) {
      if (manual) {
        return recordManualFuzzyDuplicateChallenge({ item, bankTxn: bank, requestId, confidence: duplicateCheck.confidence, candidates: duplicateCheck.candidates });
      }
      await markPossibleQboDuplicate({
        item,
        requestId,
        confidence: duplicateCheck.confidence,
        candidates: duplicateCheck.candidates,
      });
      return;
    }
  }

  const vendorGate = await timePostingStage(timing, "vendor_gate_ms", () =>
    ensureRequiredVendorBeforePosting({ item, bank, qboTxnType: intentQboTxnType, requestId, qboClient: qbo, tokenRow, manual })
  );
  timing.context.vendor_validation_mode =
    vendorGate?.vendorEnsure?.vendor_validation_mode ||
    vendorGate?.vendorEnsure?.reason ||
    vendorGate?.outcome?.stage ||
    null;
  timing.context.vendor_subtimings = vendorGate?.vendorEnsure?.vendor_subtimings || null;
  if (!vendorGate.ok) {
    timing.context.failure_code = vendorGate?.outcome?.code || vendorGate?.outcome?.reason || "vendor_gate_blocked";
    logPostingTiming({ businessId, transactionId: txnId, qboTxnType: intentQboTxnTypeForLog, manual, timing, status: "blocked", failureCode: timing.context.failure_code });
    return;
  }

  const currentAttempt=postingAttemptEvidence(executionContext);
  await insertPostAttempt({
    businessId,
    transactionId: txnId,
    status: "attempted",
    retryCount: Number(item?.meta?.post_retry_count || 0) || null,
    postAfter: item?.post_after || null,
    payloadSummary:{...payloadSummary,...currentAttempt.payloadSummary},
    attemptedAt: currentAttempt.attemptedAt,
  });

  const { data: authorizedRow, error: authorizationError } = await supabase
    .from("transaction_categorizations")
    .select("status,qbo_txn_id,posted_at,meta")
    .eq("business_id", businessId)
    .eq("transaction_id", txnId)
    .maybeSingle();
  if (
    authorizationError ||
    !authorizedRow ||
    !["approved", "auto_approved", "failed"].includes(String(authorizedRow.status || "").toLowerCase()) ||
    authorizedRow.qbo_txn_id ||
    authorizedRow.posted_at ||
    authorizedRow?.meta?.posting_cancelled_at ||
    authorizedRow?.meta?.posting_generation !== item?.meta?.posting_generation
  ) {
    await supabase
      .from("transaction_categorizations")
      .update({
        meta: { ...(authorizedRow?.meta || {}), posting_in_progress: false },
      })
      .eq("business_id", businessId)
      .eq("transaction_id", txnId);
    log.info("[books-post] posting cancelled before QBO write", {
      businessId,
      transactionId: txnId,
      reason: authorizationError ? "authorization_refresh_failed" : "posting_authorization_changed",
    });
    return;
  }

  await onProviderWriteStarted?.({ businessId, transactionId: txnId, requestId, qboTxnType: intentQboTxnTypeForLog });
  logPostSuccessStage("qbo_write_started", { businessId, transactionId: txnId, requestId, qboTxnType: intentQboTxnTypeForLog });
  const result = await timePostingStage(timing, "qbo_create_ms", () => postToQbo(item, bank, qbo, mapping, requestId)).catch(async (err) => {
    const normalized = err?.postingError || normalizePostingError(err, {
      stage: "qbo_create",
      entityType: intentQboTxnTypeForLog,
      referenceId: requestId,
      qboWriteStarted: true,
    });
    timing.context.failure_code = normalized.code;
    if (normalized.qbo_write_may_have_occurred === false) {
      await recordQboPostingRejected({ businessId, transactionId: txnId, requestId, err, executionContext });
    } else {
      await recordQboPostingUnknown({ businessId, transactionId: txnId, requestId, err });
    }
    logPostingTiming({ businessId, transactionId: txnId, qboTxnType: intentQboTxnTypeForLog, manual, timing, status: "failed", failureCode: timing.context.failure_code });
    throw err;
  });
  if (!result) {
    await recordQboPostingNoResult({
      businessId,
      transactionId: txnId,
      requestId,
      reason: "posting_returned_no_result",
    });
    await insertPostAttempt({
      businessId,
      transactionId: txnId,
      status: "skipped",
      retryCount: Number(item?.meta?.post_retry_count || 0) || null,
      postAfter: item?.post_after || null,
      payloadSummary,
      responseSummary: {
        reason: "posting_returned_no_result",
        post_error: item?.post_error || null,
      },
      attemptedAt: getNowIso(),
    });
    await supabase
      .from("transaction_categorizations")
      .update({
        meta: { ...(item.meta || {}), posting_in_progress: false },
      })
      .eq("business_id", businessId)
      .eq("transaction_id", txnId);
    return;
  }
  if (!result?.id) {
    const missingIdErr = new Error("qbo_post_missing_transaction_id");
    await recordQboPostingUnknown({ businessId, transactionId: txnId, requestId, err: missingIdErr });
    throw missingIdErr;
  }
  const { id: qboId, type: qboType } = result;
  logPostSuccessStage("qbo_write_succeeded", { businessId, transactionId: txnId, requestId, qboTxnId: qboId, qboTxnType: qboType });

  const responseSummary = {
    ...summarizeResponse(result),
    posting_timing: summarizePostingTiming(timing),
  };
  const receiptStart = Date.now();
  const postedIso = await recordQboPostingSuccess({
    businessId,
    transactionId: txnId,
    requestId,
    result,
    payloadSummary,
    responseSummary,
  });
  logPostSuccessStage("qbo_receipt_persisted", { businessId, transactionId: txnId, requestId, qboTxnId: qboId, qboTxnType: qboType });
  timing.timings.receipt_ms = (timing.timings.receipt_ms || 0) + (Date.now() - receiptStart);
  const finalTiming = summarizePostingTiming(timing);
  await insertPostAttempt({
    businessId,
    transactionId: txnId,
    status: "posted",
    qboTxnId: qboId || null,
    qboTxnType: qboType || null,
    retryCount: Number(item?.meta?.post_retry_count || 0) || null,
    postAfter: item?.post_after || null,
    payloadSummary,
    responseSummary: {
      ...responseSummary,
      posting_timing: finalTiming,
    },
    attemptedAt: postedIso,
  });
  logPostSuccessStage("local_finalize_started", { businessId, transactionId: txnId, requestId, qboTxnId: qboId, qboTxnType: qboType });
  await finalizeCategorizationAfterQboSuccess({
    db: supabase,
    item,
    businessId,
    transactionId: txnId,
    requestId,
    qboTxnId: qboId,
    qboTxnType: qboType,
    postedAt: postedIso,
    manual,
  });
  logPostSuccessStage("operation_completed", { businessId, transactionId: txnId, requestId, qboTxnId: qboId, qboTxnType: qboType });
  if (item?.meta?.taxonomy_type === "loan_payment") {
    await markLoanPaymentSplitPosted({
      db: supabase,
      businessId,
      transactionId: txnId,
      qboTxnId: qboId,
      postedAt: postedIso,
      actorType: manual === true ? "user" : "system",
    });
  }
  if (item?.meta?.taxonomy_type === "split_transaction" || item?.meta?.split_transaction_status === "confirmed") {
    await markSplitTransactionPosted({
      db: supabase,
      businessId,
      transactionId: txnId,
      qboTxnId: qboId,
      postedAt: postedIso,
    });
  }
  logPostingTiming({ businessId, transactionId: txnId, qboTxnType: qboType || intentQboTxnTypeForLog, manual, timing, status: "posted" });
  emitTaxDataChanged({
    businessId,
    taxYear: taxYearFromDate(bank?.date || postedIso),
    changeType: TAX_CHANGE_TYPES.QBO_TRANSACTION_POSTED,
    entityId: txnId,
    userId: null,
    metadata: {
      changedFields: ["status", "amount"],
      after: { status: "posted", amount: bank?.amount ?? null },
      materiality: { amount: Math.abs(Number(bank?.amount || 0)) || null, transactionCount: 1 },
    },
  });
}

function taxYearFromDate(value) {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.getFullYear() : new Date().getFullYear();
}

async function markFailed(item, message, { manual = false } = {}) {
  // The initial guard owns atomic finalization. Never follow it with separate
  // best-effort writes, including when the database finalizer was unavailable.
  if (message?.posting_failure_finalized || message?.pre_provider_failure_pending) return;
  const normalized = message?.postingError || normalizePostingError(message instanceof Error ? message : new Error(String(message || "post_failed")), {
    qboWriteStarted: message?.qbo_write_may_have_occurred === true,
  });
  const classificationInput = normalized.code === "posting_internal_failure" && message?.message
    ? message.message
    : normalized;
  const failure = classifyPostingFailure(classificationInput, {
    retryable: normalized.retryable,
    qboWriteMayHaveOccurred: normalized.qbo_write_may_have_occurred === true,
  });
  const failureCode = failure.code;
  const retries = Number(item?.meta?.post_retry_count || 0);
  const nextRetries = retries + 1;
  const nowIso = getNowIso();
  const backoffMs = computeBackoffMs(nextRetries);
  const nextAttemptIso = nowIso ? new Date(Date.parse(nowIso) + backoffMs).toISOString() : null;
  const unsupportedUnpairedCcPayment =
    failureCode === "cc_payment_post_not_supported" &&
    item?.meta?.taxonomy_type === "cc_payment" &&
    !item?.meta?.cc_payment_pair_id;
  if (unsupportedUnpairedCcPayment) {
    await markTransactionNonPostable(item, "cc_payment_pair_requires_confirmation");
    return;
  }
  const shouldStop =
    manual === true ||
    failure.terminal === true ||
    failure.retryable !== true ||
    nextRetries >= MAX_RETRIES ||
    failureCode === "cc_payment_post_not_supported" ||
    failureCode === "cc_payment_mapping_not_safe" ||
    failureCode === "cc_charge_post_not_supported";
  const meta = {
    ...(item.meta || {}),
    post_retry_count: nextRetries,
    posting_in_progress: false,
    next_post_attempt_at: nextAttemptIso,
    posting_failure_code: failureCode,
    posting_failure_detail: failure.detail,
    posting_failure_retryable: failure.retryable === true,
    posting_reconcile_before_retry: failure.reconcile_before_retry === true,
    ...(hasAuthorizedMonthlyReviewApproval(item)
      ? { manual_approval_state: shouldStop ? "needs_attention" : "posting_failed" }
      : {}),
  };
  if (failureCode === "cc_payment_post_not_supported") {
    meta.post_block_reason = "cc_payment_post_not_supported";
  }
  if (failureCode === "cc_payment_mapping_not_safe") {
    meta.post_block_reason = "cc_payment_mapping_not_safe";
  }
  if (failureCode === "cc_charge_post_not_supported") {
    meta.post_block_reason = "cc_charge_post_not_supported";
  }
  if (shouldStop) {
    meta.next_post_attempt_at = null;
  }
  if (item?.meta?.merchant_group_operation_id) {
    meta.merchant_group_operation_state = shouldStop ? "failed" : "retry_scheduled";
    meta.merchant_group_operation_stage = shouldStop ? "failed" : "retry_scheduled";
    meta.merchant_group_operation_lease_expires_at = null;
    meta.merchant_group_operation_failure_code = failureCode;
    meta.merchant_group_operation_failure_message = failure.detail;
    meta.merchant_group_operation_failed_at = nowIso;
  }
  await insertPostAttempt({
    businessId: item.business_id,
    transactionId: item.transaction_id,
    status: "failed",
    errorMessage: failureCode,
    retryCount: nextRetries,
    postAfter: item?.post_after || null,
    payloadSummary: {
      categorization_status: item?.status || null,
      final_qbo_account_id: item?.final_qbo_account_id || null,
      final_qbo_account_name: item?.final_qbo_account_name || null,
    },
    responseSummary: {
      next_post_attempt_at: meta.next_post_attempt_at || null,
      posting_in_progress: false,
      post_block_reason: meta.post_block_reason || null,
      stopped_retrying: shouldStop,
    },
    attemptedAt: nowIso,
  });
  await supabase
    .from("transaction_categorizations")
    .update({
      status: shouldStop ? "failed" : item.status,
      post_error: failureCode,
      last_post_attempt_at: nowIso,
      // The scheduler queries post_after. Persisting only the retry timestamp in
      // JSON left the original due time active and burned through every retry on
      // consecutive sweeps. Terminal failures remain explicit blocked jobs.
      post_after: shouldStop ? null : nextAttemptIso,
      meta,
    })
    .eq("business_id", item.business_id)
    .eq("transaction_id", item.transaction_id);
}

export async function postSingleBookkeepingTransactionNow({ businessId, transactionId, confirmPostAnyway = false, duplicateChallengeId = null, createNewIncomeOverride = false, manualDuplicateOverride = null, operationId = null, childOperationId = null, onProviderWriteStarted = null }) {
  if (!(await businessHasPaidEntitlement(businessId))) {
    const error = new Error("entitlement_capability_denied");
    error.status = 402;
    throw error;
  }
  if (!businessId) throw new Error("missing_business_id");
  if (!transactionId) throw new Error("missing_transaction_id");

  const { data: item, error } = await supabase
    .from("transaction_categorizations")
    .select("transaction_id,business_id,status,final_qbo_account_id,final_qbo_account_name,post_after,post_error,meta,qbo_txn_id,decided_by")
    .eq("business_id", businessId)
    .eq("transaction_id", transactionId)
    .maybeSingle();
  if (error) throw error;
  if (!item) {
    const err = new Error("transaction_not_found");
    err.status = 404;
    throw err;
  }
  if (item.status === "posted" || item.qbo_txn_id) {
    const childOperationId = item?.meta?.qbo_request_id || (item.qbo_txn_id ? `qbo:${item.qbo_txn_id}` : null);
    return {
      ok: true,
      already_posted: true,
      transaction_id: transactionId,
      qbo_txn_id: item.qbo_txn_id || null,
      qbo_request_id: item?.meta?.qbo_request_id || null,
      child_operation_id: childOperationId,
    };
  }
  const manualBank = (await fetchBankTransactions([transactionId], businessId))[transactionId] || null;
  const quickBooksPayments = detectQuickBooksPaymentsProtectedWorkflow(manualBank || {});
  if (quickBooksPayments && !hasExplicitNewTransactionChoice(item)) {
    if (hasAuthoritativeQuickBooksMatch(item)) return { ok: true, outcome: "already_matched" };
    await supabase
      .from("transaction_categorizations")
      .update({
        status: "needs_review",
        post_after: null,
        post_error: null,
        meta: quickBooksPaymentsProtectedMeta(item.meta || {}, quickBooksPayments),
        updated_at: getNowIso(),
      })
      .eq("business_id", businessId)
      .eq("transaction_id", transactionId)
      .in("status", ["needs_review", "uncategorized", "approved", "auto_approved", "failed", "handled"]);
    return { ok: true, outcome: "match_required", reason: "quickbooks_payments_match_required" };
  }
  const duplicatePostAnyway = Boolean(
    confirmPostAnyway === true && duplicateChallengeId &&
    item?.meta?.possible_qbo_duplicate === true &&
    item?.meta?.qbo_duplicate_challenge_id === duplicateChallengeId &&
    Date.parse(item?.meta?.qbo_duplicate_challenge_expires_at || "") > Date.now()
  );
  if (!duplicatePostAnyway && !["approved", "auto_approved", "failed"].includes(item.status)) {
    const err = new Error("transaction_not_handled");
    err.status = 400;
    throw err;
  }
  let confirmedSplit = null;
  if (hasConfirmedSplitTransactionMeta(item)) {
    confirmedSplit = await fetchConfirmedSplitTransaction({
      db: supabase,
      businessId,
      transactionId,
    });
    if (String(confirmedSplit?.id || "") !== String(item?.meta?.split_transaction_id || "")) confirmedSplit = null;
  }
  if (!item.final_qbo_account_id && !item?.meta?.cc_payment_cc_qbo_account_id && !confirmedSplit) {
    const err = new Error("missing_final_qbo_account");
    err.status = 400;
    throw err;
  }
  if (item.final_qbo_account_id && !confirmedSplit) {
    const { data: approvedAccount, error: approvedAccountError } = await supabase
      .from("qbo_accounts_cache")
      .select("qbo_account_id,name,active")
      .eq("business_id", businessId)
      .eq("qbo_account_id", String(item.final_qbo_account_id))
      .maybeSingle();
    if (approvedAccountError) throw approvedAccountError;
    if (!approvedAccount?.qbo_account_id) {
      const err = new Error("final_qbo_account_not_found");
      err.status = 409;
      throw err;
    }
    if (approvedAccount.active === false) {
      const err = new Error("final_qbo_account_inactive");
      err.status = 409;
      throw err;
    }
    item.final_qbo_account_name = approvedAccount.name || item.final_qbo_account_name || null;
  }

  let handleResult = null;
  try {
    if (createNewIncomeOverride) {
      if (manualDuplicateOverride) {
        handleResult = await handleItem(item, { manual: true, confirmPostAnyway, duplicateChallengeId, createNewIncomeOverride: true, manualDuplicateOverride, operationId, childOperationId, onProviderWriteStarted });
      } else {
        handleResult = await handleItem(item, { manual: true, confirmPostAnyway, duplicateChallengeId, createNewIncomeOverride: true, operationId, childOperationId, onProviderWriteStarted });
      }
    } else {
      if (manualDuplicateOverride) {
        handleResult = await handleItem(item, { manual: true, confirmPostAnyway, duplicateChallengeId, manualDuplicateOverride, operationId, childOperationId, onProviderWriteStarted });
      } else {
        handleResult = await handleItem(item, { manual: true, confirmPostAnyway, duplicateChallengeId, operationId, childOperationId, onProviderWriteStarted });
        if (handleResult?.outcome === "confirmation_required") return handleResult;
      }
    }
  } catch (err) {
    const postingIntent = await fetchExistingQboPostingIntent(businessId, transactionId).catch(() => null);
    if (postingIntent?.status === "posted" && postingIntent?.qbo_txn_id) {
      const finalized = await finalizeCategorizationAfterQboSuccess({
        db: supabase,
        item,
        businessId,
        transactionId,
        requestId: postingIntent.request_id,
        qboTxnId: postingIntent.qbo_txn_id,
        qboTxnType: postingIntent.qbo_txn_type,
        postedAt: postingIntent.posted_at || getNowIso(),
        manual: true,
      });
      return {
        ok: true,
        status: "completed_with_warning",
        warning: "local_finalize_reconciled",
        transaction_id: transactionId,
        qbo_txn_id: postingIntent.qbo_txn_id,
        qbo_txn_type: postingIntent.qbo_txn_type || null,
        posted_at: postingIntent.posted_at || finalized?.row?.posted_at || null,
        qbo_request_id: postingIntent.request_id || null,
        child_operation_id: postingIntent.request_id || `qbo:${postingIntent.qbo_txn_id}`,
      };
    }
    // A user-initiated failure stays visible for an explicit user retry; it
    // must not quietly enter the background scheduler.
    await markFailed(item, err, { manual: true });
    if (postingIntent?.request_id) {
      err.qbo_request_id = postingIntent.request_id;
      err.child_operation_id = postingIntent.request_id;
    }
    err.status = err.status || 400;
    throw err;
  }

  const { data: posted, error: postedErr } = await supabase
    .from("transaction_categorizations")
    .select("transaction_id,status,qbo_txn_id,qbo_txn_type,posted_at,post_error,meta")
    .eq("business_id", businessId)
    .eq("transaction_id", transactionId)
    .maybeSingle();
  if (postedErr) throw postedErr;
  if (!posted?.qbo_txn_id || posted.status !== "posted") {
    const err = new Error(handleResult?.outcome === "confirmation_required" ? "duplicate_candidate_changed_review_again" : posted?.post_error || "manual_post_not_completed");
    const duplicateReview = posted?.meta?.possible_qbo_duplicate === true;
    err.status = duplicateReview ? 409 : 400;
    if (duplicateReview) {
      err.duplicate_check_result = {
        status: "completed_possible_match",
        confidence: posted?.meta?.qbo_duplicate_detection_confidence || "AMBIGUOUS",
        candidates: posted?.meta?.qbo_duplicate_candidates || [],
      };
    }
    err.qbo_request_id = posted?.meta?.qbo_request_id || null;
    err.child_operation_id = posted?.meta?.qbo_request_id || null;
    throw err;
  }
  return {
    ok: true,
    transaction_id: transactionId,
    status: posted.status,
    qbo_txn_id: posted.qbo_txn_id || null,
    qbo_txn_type: posted.qbo_txn_type || null,
    posted_at: posted.posted_at || null,
    qbo_request_id: posted?.meta?.qbo_request_id || null,
    child_operation_id: posted?.meta?.qbo_request_id || (posted.qbo_txn_id ? `qbo:${posted.qbo_txn_id}` : null),
  };
}

async function runOnce(options = {}) {
  const businessId = options?.businessId || null;
  const force = options?.force === true;
  const skipMerchantApprovalOperations = options?.skipMerchantApprovalOperations === true;
  const transactionIds = uniqueValues(options?.transactionIds || []);
  const summary = {
    ok: true,
    forced: force,
    pending: 0,
    due: 0,
    eligible: 0,
    held: 0,
    blocked: 0,
    skipped: 0,
    attempted: 0,
    failed: 0,
    preload_failed: 0,
    preload_missing: 0,
    deferred: 0,
    auto_post_disabled: 0,
    merchant_approval_operations: 0,
    merchant_approval_operations_failed: 0,
    exact_transaction_count: transactionIds.length,
    businesses_failed: 0,
  };
  try {
    if (businessId && !(await businessHasPaidEntitlement(businessId))) {
      summary.skipped = 1;
      return summary;
    }
    if (businessId) {
      const autoPostEnabled = await getAutoPostToQuickBooks(supabase, businessId);
      if (!autoPostEnabled) {
        summary.auto_post_disabled = 1;
        return summary;
      }
    }
    if (!skipMerchantApprovalOperations) {
      const approvalOps = await processPendingMerchantBacklogApprovalOperations({
        db: supabase,
        businessId,
        duplicatePreflight: createCachedLiveDuplicatePreflight(),
        graceHours: 0,
      });
      summary.merchant_approval_operations = approvalOps.processed_count || 0;
      summary.merchant_approval_operations_failed = approvalOps.failed_count || 0;
    }
    const pending = await fetchPending(businessId, { force, transactionIds });
    summary.pending = pending.length;
    if (!pending.length) return summary;

    const nowTs = Date.now();
    let duePending = force
      ? pending || []
      : (pending || []).filter((item) => {
          const next = item?.meta?.next_post_attempt_at ? Date.parse(item.meta.next_post_attempt_at) : null;
          if (next && next > nowTs) return false;
          return true;
        });
    const dueBusinessIds = Array.from(new Set((duePending || []).map((item) => item.business_id).filter(Boolean)));
    const entitledBusinessIds = new Set(await filterEntitledBusinessIds(dueBusinessIds));
    const entitlementBlockedRows = duePending.filter((item) => !entitledBusinessIds.has(item.business_id));
    duePending = duePending.filter((item) => entitledBusinessIds.has(item.business_id));
    summary.skipped += entitlementBlockedRows.length;
    const policyByBusiness = {};
    for (const biz of dueBusinessIds) {
      try {
        policyByBusiness[biz] = await getAutoPostPolicy(supabase, biz);
      } catch (err) {
        summary.businesses_failed += 1;
        log.error("[books-post] business policy fetch failed", {
          stage: "auto_post_policy",
          business_id: biz,
          error: sanitizeError(err),
        });
        policyByBusiness[biz] = { enabled: false, policy_columns_available: false };
      }
    }
    const autoPostDisabledRows = duePending.filter((item) => policyByBusiness[item.business_id]?.enabled !== true);
    duePending = duePending.filter((item) => policyByBusiness[item.business_id]?.enabled === true);
    summary.auto_post_disabled = autoPostDisabledRows.length;
    summary.due = duePending.length;
    if (!duePending.length) return summary;

    const byBusiness = duePending.reduce((acc, item) => {
      const key = item.business_id;
      if (!key) return acc;
      if (!acc[key]) acc[key] = new Set();
      acc[key].add(item.transaction_id);
      return acc;
    }, {});
    const bankCache = {};
    const failedPreloadIds = new Set();
    const missingPreloadIds = new Set();
    for (const [biz, idsSet] of Object.entries(byBusiness)) {
      const ids = Array.from(idsSet);
      try {
        const preload = await fetchBankTransactions(ids, biz, { returnDetails: true });
        bankCache[biz] = preload.rowsById || {};
        for (const id of preload.failedIds || []) failedPreloadIds.add(`${biz}:${id}`);
        for (const id of preload.missingIds || []) missingPreloadIds.add(`${biz}:${id}`);
        if (preload.errors?.length) {
          log.warn("[books-post] bank preload completed with gaps", {
            stage: "bank_preload_summary",
            business_id: biz,
            requested: ids.length,
            loaded: Object.keys(bankCache[biz]).length,
            failed: preload.failedIds?.length || 0,
            missing: preload.missingIds?.length || 0,
          });
        }
      } catch (err) {
        summary.businesses_failed += 1;
        bankCache[biz] = {};
        for (const id of ids) failedPreloadIds.add(`${biz}:${id}`);
        log.error("[books-post] bank preload failed for business", {
          stage: "bank_preload_business",
          business_id: biz,
          id_count: ids.length,
          error: sanitizeError(err),
        });
      }
    }
    summary.preload_failed = failedPreloadIds.size;
    summary.preload_missing = missingPreloadIds.size;

    const nowIso = new Date().toISOString();
    const checkUpdates = [];
    let eligible = (duePending || []).filter((item) => {
      const preloadKey = `${item.business_id}:${item.transaction_id}`;
      if (failedPreloadIds.has(preloadKey) || missingPreloadIds.has(preloadKey)) {
        return false;
      }
      const bankTxn = (bankCache[item.business_id] || {})[item.transaction_id];
      const scope = classifyAutoPostOperationalScope({
        item,
        bankTxn,
        policy: policyByBusiness[item.business_id],
      });
      if (!scope.allowed) {
        if (scope.code === "historical_scope_review_required") summary.held += 1;
        else summary.blocked += 1;
        return false;
      }
      const checkHit =
        item?.meta?.is_check === true
          ? {
              is_check: true,
              confidence: item?.meta?.check_confidence || null,
              reason: item?.meta?.check_reason || null,
              check_number: item?.meta?.check_number || null,
            }
          : isCheck(bankTxn || {});
      if (item?.meta?.is_check === true || checkHit.is_check) {
        const approvedAndFinal = item.status === "approved" && item.final_qbo_account_id;
        if (!approvedAndFinal) {
          if (process.env.NODE_ENV !== "production") {
            log.info("[books-post] blocking check txn pending manual approval", item.transaction_id);
          }
          const existingMeta = item.meta || {};
          const checkMeta = {
            is_check: true,
            check_confidence: checkHit.confidence,
            check_reason: checkHit.reason,
            ...(checkHit.check_number ? { check_number: checkHit.check_number } : {}),
            taxonomy_flags: { ...(existingMeta.taxonomy_flags || {}), is_check: true },
          };
          checkUpdates.push({
            business_id: item.business_id,
            transaction_id: item.transaction_id,
            status: postingFailureStatus(item.status),
            post_after: null,
            post_error: "blocked_check_requires_manual_approval",
            last_post_attempt_at: nowIso,
            meta: { ...existingMeta, ...checkMeta },
          });
          return false;
        }
        return true;
      }
      const authorityResolvedItem = applyManualAccountAuthorityToPostingItem(applySpecializedTypeAuthority(item));
      if (authorityResolvedItem?.meta?.taxonomy_type === "transfer_internal") {
        if (process.env.NODE_ENV !== "production") {
          log.info("[books-post] skipping transfer taxonomy txn", item.transaction_id);
        }
        return false;
      }
      if (authorityResolvedItem?.meta?.taxonomy_type === "owner_draw" || authorityResolvedItem?.meta?.taxonomy_type === "owner_contribution") {
        if (process.env.NODE_ENV !== "production") {
          log.info("[books-post] skipping owner move taxonomy txn", item.transaction_id);
        }
        return false;
      }
      const looksCcMeta =
        authorityResolvedItem?.meta?.cc_payment_bank_qbo_account_id ||
        authorityResolvedItem?.meta?.cc_payment_cc_qbo_account_id ||
        authorityResolvedItem?.meta?.cc_payment_mapping_confidence;
      if (authorityResolvedItem?.meta?.taxonomy_type === "cc_payment" || looksCcMeta) {
        const safeCc =
          authorityResolvedItem?.meta?.safe_to_auto_post === true &&
          authorityResolvedItem?.meta?.cc_payment_bank_qbo_account_id &&
          authorityResolvedItem?.meta?.cc_payment_cc_qbo_account_id;
        if (!safeCc) {
          if (process.env.NODE_ENV !== "production") {
            log.info("[books-post] skipping cc_payment without safe mapping", item.transaction_id);
          }
          return false;
        }
        return true;
      }
      if (authorityResolvedItem?.meta?.taxonomy_type === "refund") {
        if (process.env.NODE_ENV !== "production") {
          log.info("[books-post] skipping refund taxonomy txn", item.transaction_id);
        }
        return false;
      }
      const safe = authorityResolvedItem?.meta?.safe_to_auto_post === true;
      const ordinaryPersistedAuthority =
        Boolean(authorityResolvedItem?.final_qbo_account_id) &&
        isOutflowLike(bankTxn) &&
        !String(authorityResolvedItem?.meta?.taxonomy_type || "").trim();
      if (item.status === "approved") return ordinaryPersistedAuthority || safe || item?.meta?.auto_approve_reason === "manual_user";
      if (item.status === "auto_approved") return ordinaryPersistedAuthority || safe;
      if (item.status === "failed") return ordinaryPersistedAuthority || safe || item?.meta?.auto_approve_reason === "manual_user";
      return false;
    });
    if (checkUpdates.length) {
      for (const update of checkUpdates) {
        await insertPostAttempt({
          businessId: update.business_id,
          transactionId: update.transaction_id,
          status: "skipped",
          errorMessage: update.post_error || "blocked_check_requires_manual_approval",
          postAfter: update.post_after || null,
          responseSummary: {
            reason: "blocked_check_requires_manual_approval",
          },
          attemptedAt: update.last_post_attempt_at || nowIso,
        });
      }
      const { error: checkErr } = await supabase
        .from("transaction_categorizations")
        .upsert(checkUpdates, { onConflict: "business_id,transaction_id" });
      if (checkErr) {
        log.error("[books-post] failed to mark check txns", checkErr?.message || checkErr);
      }
    }
    const unsafeCcDue = (pending || []).filter((item) => {
      const looksCcMeta =
        item?.meta?.taxonomy_type === "cc_payment" ||
        item?.meta?.cc_payment_bank_qbo_account_id ||
        item?.meta?.cc_payment_cc_qbo_account_id ||
        item?.meta?.cc_payment_mapping_confidence;
      const safeCc =
        looksCcMeta &&
        item?.meta?.safe_to_auto_post === true &&
        item?.meta?.cc_payment_bank_qbo_account_id &&
        item?.meta?.cc_payment_cc_qbo_account_id;
      return looksCcMeta && !safeCc;
    });
    if (unsafeCcDue.length) {
      const updates = unsafeCcDue.map((item) => ({
        business_id: item.business_id,
        transaction_id: item.transaction_id,
        post_after: null,
        post_error: "cc_payment_mapping_not_safe",
        meta: {
          ...(item.meta || {}),
          post_block_reason: "cc_payment_mapping_not_safe",
        },
      }));
      for (const update of updates) {
        await insertPostAttempt({
          businessId: update.business_id,
          transactionId: update.transaction_id,
          status: "skipped",
          errorMessage: update.post_error || "cc_payment_mapping_not_safe",
          postAfter: update.post_after || null,
          responseSummary: {
            reason: "cc_payment_mapping_not_safe",
          },
          attemptedAt: nowIso,
        });
      }
      const { error: ccUpdateErr } = await supabase
        .from("transaction_categorizations")
        .upsert(updates, { onConflict: "business_id,transaction_id" });
      if (ccUpdateErr) {
        log.error("[books-post] failed to clear unsafe cc mappings", ccUpdateErr?.message || ccUpdateErr);
      }
    }
    const guardedEligible = [];
    for (const item of eligible) {
      const bankTxn = (bankCache[item.business_id] || {})[item.transaction_id];
      const amount = Number(bankTxn?.amount || 0);
      const direction = String(bankTxn?.direction || "").toUpperCase();
      const isIncomingDeposit = amount > 0 && (direction === "INFLOW" || !direction);
      const isProcessorFee = detectProcessorSettlementActivity(bankTxn)?.kind === "fee";
      const isCcWorkflow =
        item?.meta?.taxonomy_type === "cc_payment" ||
        item?.meta?.cc_payment_bank_qbo_account_id ||
        item?.meta?.cc_payment_cc_qbo_account_id ||
        item?.meta?.cc_payment_mapping_confidence;
      // Processor fees share deposit match discovery. A durable create-new
      // decision must supersede that proposal for fees too, before discovery
      // can persist another match blocker on the approved categorization.
      if ((isIncomingDeposit || isProcessorFee) && hasFinalCategorizeAsNewResolution(item)) {
        guardedEligible.push(item);
        continue;
      }
      if ((!isIncomingDeposit && !isProcessorFee) || isCcWorkflow) {
        guardedEligible.push(item);
        continue;
      }
      const depositGuard = await evaluateIncomingDepositPostingGuard({
        businessId: item.business_id,
        bankTransactionId: item.transaction_id,
        actorRole: "auto_post_selection",
      });
      if (depositGuard.allowed) {
        guardedEligible.push(item);
        continue;
      }
      summary.blocked += 1;
      await insertPostAttempt({
        businessId: item.business_id,
        transactionId: item.transaction_id,
        status: "skipped",
        errorMessage: depositGuard.reason || "incoming_deposit_match_required",
        postAfter: item?.post_after || null,
        responseSummary: {
          reason: depositGuard.reason || "incoming_deposit_match_required",
          incoming_deposit_match_status: depositGuard.result?.status || null,
          confidence_tier: depositGuard.result?.confidence_tier || null,
          reason_codes: depositGuard.result?.reason_codes || [],
        },
        attemptedAt: nowIso,
      });
    }
    eligible = guardedEligible;
    summary.eligible = eligible.length;
    summary.skipped = duePending.length - eligible.length;
    if (process.env.NODE_ENV !== "production" && duePending.length) {
      const skipped = duePending.length - eligible.length;
      if (skipped > 0) {
        log.info("[books-post] skipped pending without safe flag", { skipped, total: duePending.length });
      }
    }

    const batch = eligible.slice(0, Math.max(1, POSTING_BATCH_SIZE));
    summary.deferred = Math.max(eligible.length - batch.length, 0);
    const attemptedBusinesses = new Set();
    let consecutiveSystemicFailures = 0;
    for (const item of batch) {
      try {
        await handleItem(item);
        summary.attempted += 1;
        consecutiveSystemicFailures = 0;
        if (item.business_id) attemptedBusinesses.add(item.business_id);
        await sleep(150); // small delay to avoid hammering QBO
      } catch (err) {
        summary.failed += 1;
        const sanitized = sanitizeError(err);
        log.error("[books-post] transaction failed", {
          stage: "transaction_post",
          business_id: item.business_id,
          transaction_id: item.transaction_id,
          error: sanitized,
        });
        if (err?.qbo_write_succeeded !== true) {
          await markFailed(item, err);
        } else {
          logPostSuccessStage("local_finalize_pending", {
            businessId: item.business_id,
            transactionId: item.transaction_id,
            requestId: err?.qbo_request_id || null,
            warning: err?.code || err?.message || "qbo_succeeded_local_finalize_pending",
          });
        }
        if (isTransientPreloadError(err) || String(err?.message || "").toLowerCase().includes("fetch failed")) {
          consecutiveSystemicFailures += 1;
        } else {
          consecutiveSystemicFailures = 0;
        }
        if (consecutiveSystemicFailures >= SYSTEMIC_FAILURE_THRESHOLD) {
          log.error("[books-post] circuit breaker opened for run", {
            stage: "circuit_breaker",
            threshold: SYSTEMIC_FAILURE_THRESHOLD,
            business_id: item.business_id,
          });
          summary.circuit_breaker_open = true;
          break;
        }
      }
    }
    for (const biz of attemptedBusinesses) {
      triggerContractorCfoInsightsBestEffort({
        businessId: biz,
        trigger: "books_posted",
        force: false,
      });
    }
    return summary;
  } catch (err) {
    log.error("[books-post] runOnce error", err?.message || err);
    return { ...summary, ok: false, error: err?.message || "books_post_run_failed" };
  }
}

export function startBooksPostingCron() {
  if (!booksPostingStartupDecision().enabled) {
    log.info("[books-post] worker configuration", {
      enabled: false,
      disabled_reason: "DISABLE_BOOKS_POST_CRON",
      cadence_minutes: POLL_MINUTES,
      batch_size: POSTING_BATCH_SIZE,
      maximum_retries: MAX_RETRIES,
      worker_instance: serviceIdentity(),
    });
    return;
  }
  const intervalMs = Math.max(1, POLL_MINUTES) * 60 * 1000;
  log.info("[books-post] worker configuration", {
    enabled: true,
    cadence_minutes: POLL_MINUTES,
    batch_size: POSTING_BATCH_SIZE,
    maximum_retries: MAX_RETRIES,
    due_query_page_size: DUE_QUERY_PAGE_SIZE,
    maximum_due_rows_per_sweep: MAX_DUE_ROWS_PER_SWEEP,
    worker_instance: serviceIdentity(),
  });
  // Do not leave already-due jobs waiting for the first interval after a deploy.
  booksPostSweepRunning = true;
  runSweepWithDiagnostics("startup")
    .catch((err) => log.error("[books-post] startup sweep error", { error_class: sanitizedErrorClass(err) }))
    .finally(() => {
      booksPostSweepRunning = false;
    });
  processVendorRuleLearningRetryJobs()
    .catch((err) => log.error("[books-post] vendor rule learning startup sweep error", err));
  setInterval(() => {
    if (booksPostSweepRunning) return;
    booksPostSweepRunning = true;
    runSweepWithDiagnostics("interval")
      .catch((err) => log.error("[books-post] interval error", { error_class: sanitizedErrorClass(err) }))
      .finally(() => {
        booksPostSweepRunning = false;
      });
  }, intervalMs);

  if (process.env.DISABLE_MERCHANT_APPROVAL_QUEUE === "true") return;
  const queueIntervalMs = Math.max(1, MERCHANT_APPROVAL_QUEUE_SECONDS) * 1000;
  log.info("[books-post] merchant approval queue started, interval seconds:", MERCHANT_APPROVAL_QUEUE_SECONDS);
  createAdaptivePollLoop({
    baseMs: queueIntervalMs,
    maxMs: 30_000,
    run: async () => {
      if (merchantApprovalQueueRunning) return null;
      merchantApprovalQueueRunning = true;
      try {
        const result = await runMerchantApprovalQueueOnce();
        if (result.ok === false || result.merchant_approval_operations?.failed_count > 0) {
          throw new Error("merchant_approval_sweep_failed");
        }
        return result;
      } finally {
        merchantApprovalQueueRunning = false;
      }
    },
    hasWork: (result) => Number(result?.merchant_approval_operations?.scanned || 0) > 0,
    onError: (err) => log.error("[books-post] merchant approval queue error", { error_class: sanitizedErrorClass(err) }),
  }).start();
  setInterval(() => {
    if (vendorRuleLearningQueueRunning) return;
    vendorRuleLearningQueueRunning = true;
    processVendorRuleLearningRetryJobs()
      .catch((err) => log.error("[books-post] vendor rule learning queue error", err))
      .finally(() => {
        vendorRuleLearningQueueRunning = false;
      });
  }, Math.max(queueIntervalMs, 30_000));
}

export function signalBooksPostingWakeup() {
  if (!booksPostingStartupDecision().enabled || booksPostSweepRunning) return false;
  booksPostSweepRunning=true;
  setTimeout(()=>Promise.resolve().then(()=>booksPostingStartupDecision().enabled ? runSweepWithDiagnostics("admission_committed") : undefined)
    .catch(error=>log.error("[books-post] wakeup failed",{code:sanitizedErrorClass(error)}))
    .finally(()=>{booksPostSweepRunning=false;}),0);
  return true;
}

function sanitizedErrorClass(error) {
  return String(error?.code || error?.name || "books_post_sweep_failed").replace(/[^a-zA-Z0-9_.-]/g, "_").slice(0, 96);
}

async function runSweepWithDiagnostics(trigger) {
  const startedAt = new Date().toISOString();
  log.info("[books-post] sweep started", {
    trigger,
    started_at: startedAt,
    worker_instance: serviceIdentity(),
  });
  try {
    const summary = await runOnce();
    // Due financial work has priority. The fallback only examines v2 markers
    // in the existing transaction/job population, never the legacy cohort.
    const admissions=await continueAutoPostAdmissions(supabase);
    if(admissions.some(result=>result.ok===false)){summary.ok=false;summary.error="auto_post_admission_needs_retry";}
    log.info("[books-post] sweep completed", {
      trigger,
      started_at: startedAt,
      completed_at: new Date().toISOString(),
      worker_instance: serviceIdentity(),
      eligible: summary?.eligible || 0,
      claimed: summary?.attempted || 0,
      posted: Math.max((summary?.attempted || 0) - (summary?.failed || 0), 0),
      retried: summary?.retry_scheduled || 0,
      blocked: summary?.blocked || 0,
      failed: summary?.failed || 0,
      deferred: summary?.deferred || 0,
      ok: summary?.ok !== false,
      error_class: summary?.ok === false ? sanitizedErrorClass({ code: summary?.error }) : null,
    });
    return summary;
  } catch (error) {
    log.error("[books-post] sweep completed", {
      trigger,
      started_at: startedAt,
      completed_at: new Date().toISOString(),
      worker_instance: serviceIdentity(),
      eligible: 0,
      claimed: 0,
      posted: 0,
      retried: 0,
      blocked: 0,
      failed: 1,
      ok: false,
      error_class: sanitizedErrorClass(error),
    });
    throw error;
  }
}

export const runBooksPostOnce = runOnce;

function mergeMerchantApprovalWakeup(options = {}) {
  const businessId = options?.businessId || null;
  const key = businessId || "*";
  const existing = pendingMerchantApprovalWakeups.get(key) || {
    businessId,
    limit: 25,
    operationIds: new Set(),
    transactionIds: new Set(),
    requestedAt: new Date().toISOString(),
  };
  existing.limit = Math.max(existing.limit || 25, Number(options?.limit || 25));
  if (options?.operationId) existing.operationIds.add(options.operationId);
  for (const id of options?.transactionIds || []) {
    if (id) existing.transactionIds.add(id);
  }
  pendingMerchantApprovalWakeups.set(key, existing);
  return existing;
}

function drainMerchantApprovalWakeups() {
  const targets = Array.from(pendingMerchantApprovalWakeups.values()).map((target) => ({
    businessId: target.businessId || null,
    limit: target.limit || 25,
    operationIds: Array.from(target.operationIds || []),
    transactionIds: Array.from(target.transactionIds || []),
    requestedAt: target.requestedAt || null,
  }));
  pendingMerchantApprovalWakeups.clear();
  return targets.length ? targets : [{ businessId: null, limit: 25, operationIds: [], transactionIds: [], requestedAt: null }];
}

function collectImmediateMerchantApprovalPostingIds(approvalOps = {}) {
  const nowMs = Date.now();
  const byBusiness = new Map();
  for (const processed of approvalOps?.processed || []) {
    const businessId = processed?.business_id || null;
    if (!businessId) continue;
    for (const row of processed?.result?.scheduled || []) {
      if (!row?.transaction_id) continue;
      const postAfterMs = Date.parse(row.post_after || "");
      if (!Number.isFinite(postAfterMs) || postAfterMs > nowMs + 1000) continue;
      if (!byBusiness.has(businessId)) byBusiness.set(businessId, new Set());
      byBusiness.get(businessId).add(row.transaction_id);
    }
  }
  return Array.from(byBusiness.entries()).map(([business_id, ids]) => ({
    business_id,
    transaction_ids: Array.from(ids).sort(),
  }));
}

function scheduleMerchantApprovalWakeup() {
  if (merchantApprovalQueueWakeupQueued || merchantApprovalWakeupRunning) return;
  merchantApprovalQueueWakeupQueued = true;
  setTimeout(() => {
    merchantApprovalQueueWakeupQueued = false;
    runMerchantApprovalWakeups()
      .catch((err) => log.error("[books-post] merchant approval wakeup error", err))
      .finally(() => {
        if (pendingMerchantApprovalWakeups.size) scheduleMerchantApprovalWakeup();
      });
  }, 0);
}

export function signalMerchantApprovalQueueWakeup(options = {}) {
  if (process.env.DISABLE_MERCHANT_APPROVAL_QUEUE === "true") return { queued: false, reason: "disabled" };
  const target = mergeMerchantApprovalWakeup(options);
  logMerchantApprovalTimeline("approval_wake_requested", {
    operation_id: options?.operationId || null,
    business_id: target.businessId,
    transaction_ids: Array.from(target.transactionIds || []),
    requested_at: target.requestedAt,
    reason: merchantApprovalWakeupRunning ? "wakeup_runner_busy" : merchantApprovalQueueWakeupQueued ? "wakeup_queued" : "wakeup_scheduled",
  });
  scheduleMerchantApprovalWakeup();
  return {
    queued: true,
    reason: merchantApprovalWakeupRunning ? "queued_after_active_wakeup" : merchantApprovalQueueWakeupQueued ? "queued" : "scheduled",
  };
}

async function runMerchantApprovalWakeups() {
  if (merchantApprovalWakeupRunning) return { ok: true, skipped: true, reason: "targeted_wakeup_already_running" };
  merchantApprovalWakeupRunning = true;
  const results = [];
  try {
    const targets = drainMerchantApprovalWakeups();
    for (const target of targets) {
      logMerchantApprovalTimeline("approval_wake_received", {
        operation_id: target.operationIds[0] || null,
        business_id: target.businessId,
        transaction_ids: target.transactionIds,
        requested_at: target.requestedAt,
      });
      results.push(await runMerchantApprovalQueueOnce({
        businessId: target.businessId,
        limit: target.limit,
        operationIds: target.operationIds,
        transactionIds: target.transactionIds,
        requestedAt: target.requestedAt,
        targeted: true,
      }));
    }
    return { ok: true, results };
  } finally {
    merchantApprovalWakeupRunning = false;
  }
}

export async function runMerchantApprovalQueueOnce(options = {}) {
  const businessId = options?.businessId || null;
  const targetedTransactionIds = Array.isArray(options?.transactionIds) ? options.transactionIds : [];
  const targetedOperationIds = Array.isArray(options?.operationIds) ? options.operationIds : [];
  for (const operationId of options?.targeted ? (targetedOperationIds.length ? targetedOperationIds : [null]) : []) {
    logMerchantApprovalTimeline("approval_claim_attempted", {
      operation_id: operationId,
      business_id: businessId,
      transaction_ids: targetedTransactionIds,
      requested_at: options?.requestedAt || null,
      reason: options?.targeted ? "targeted_wakeup" : "periodic_sweep",
    });
  }
  const approvalOps = await processPendingMerchantBacklogApprovalOperations({
    db: supabase,
    businessId,
    duplicatePreflight: options?.duplicatePreflight || createCachedLiveDuplicatePreflight(),
    graceHours: 0,
    limit: options?.limit || 25,
    operationIds: targetedOperationIds,
    transactionIds: targetedTransactionIds,
  });
  let postingSweep = null;
  const immediatePostingGroups = collectImmediateMerchantApprovalPostingIds(approvalOps);
  if (immediatePostingGroups.length) {
    postingSweep = [];
    for (const group of immediatePostingGroups) {
      const operation = approvalOps?.processed?.find((item) => item.business_id === group.business_id && (item.result?.scheduled || []).some((row) => group.transaction_ids.includes(row.transaction_id)));
      log.info("[books-post] merchant approval exact posting dispatch", {
        stage: "merchant_approval_exact_posting_dispatch",
        business_id: group.business_id,
        operation_id: operation?.operation_id || null,
        transaction_count: group.transaction_ids.length,
      });
      logMerchantApprovalTimeline("merchant_approval_exact_posting_dispatch", {
        operation_id: operation?.operation_id || null,
        business_id: group.business_id,
        transaction_ids: group.transaction_ids,
        requested_at: options?.requestedAt || null,
      });
      postingSweep.push(await runOnce({
        businessId: group.business_id,
        transactionIds: group.transaction_ids,
        force: false,
        skipMerchantApprovalOperations: true,
      }));
    }
  }
  return {
    ok: approvalOps.ok !== false && (Array.isArray(postingSweep) ? postingSweep.every((sweep) => sweep?.ok !== false) : postingSweep?.ok !== false),
    merchant_approval_operations: approvalOps,
    posting_sweep: postingSweep,
    immediate_posting_groups: immediatePostingGroups,
  };
}
