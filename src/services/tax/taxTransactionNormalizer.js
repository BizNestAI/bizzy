// /src/services/tax/taxTransactionNormalizer.js
import { hasPostedCategorization, hasPostedQboRecord, normalizeStatus } from "./taxTransactionEligibility.js";
import { buildQboGlAccountEvidence } from "./taxQboGlNormalizer.js";
import { resolvePostedLineAllocation } from "./taxPostedLineAllocation.js";

export function normalizePostedTransactionForTax({ bankTransaction, categorization, qboPostedTransaction, qboAccount } = {}) {
  const bank = bankTransaction || {};
  const cat = categorization || {};
  const qbo = qboPostedTransaction || {};
  const amount = finiteNumber(bank.amount);
  const originalSignedAmount = bank.signed_amount == null ? amount : finiteNumber(bank.signed_amount);
  const allocation = resolvePostedLineAllocation({ receipt: qbo, bankSignedAmount: originalSignedAmount, legacyAccount: qboAccount });
  const signedAmount = allocation && !allocation.error ? allocation.signedAmount : originalSignedAmount;
  const qboTxnId = cat.qbo_txn_id || qbo.qbo_txn_id || null;
  const qboTxnType = cat.qbo_txn_type || qbo.qbo_txn_type || null;
  const qboIdMismatch = Boolean(cat.qbo_txn_id && qbo.qbo_txn_id && String(cat.qbo_txn_id) !== String(qbo.qbo_txn_id));
  const qboTypeMismatch = Boolean(cat.qbo_txn_type && qbo.qbo_txn_type && String(cat.qbo_txn_type) !== String(qbo.qbo_txn_type));
  const qboStatus = normalizeStatus(qbo.status);
  const catStatus = normalizeStatus(cat.status);
  const receiptBackedBizziPost = hasReceiptBackedBizziPost({ categorization: cat, qboPostedTransaction: qbo });
  const destination = allocation?.account;
  const gl = buildQboGlAccountEvidence({ categorization: allocation ? {
    final_qbo_account_id: destination?.accountId,
    final_qbo_account_name: destination?.accountName,
    qbo_account_type: destination?.accountType,
    qbo_account_subtype: destination?.accountSubtype,
  } : cat, qboPostedTransaction: allocation ? {} : qbo, qboAccount: allocation ? {} : qboAccount });
  const sourceWarnings = [];
  if (allocation?.error) sourceWarnings.push(allocation.error);

  if (qboIdMismatch || qboTypeMismatch) sourceWarnings.push("qbo_id_mismatch");
  if (!gl.qboAccountId && !gl.qboAccountName) sourceWarnings.push("missing_qbo_account");
  if (!bank.counterparty_name && !bank.merchant_name) sourceWarnings.push("missing_counterparty");
  if (!bank.direction) sourceWarnings.push("missing_direction");
  if (qboStatus && catStatus === "posted" && !["posted", ""].includes(qboStatus)) sourceWarnings.push("conflicting_post_status");
  if (bank.signed_amount == null) sourceWarnings.push("missing_signed_amount");
  if (!cat.meta?.taxonomy_type) sourceWarnings.push("missing_taxonomy_hint");

  return {
    transactionId: bank.id || cat.transaction_id || qbo.transaction_id || null,
    businessId: bank.business_id || cat.business_id || qbo.business_id || null,
    transactionDate: dateOnly(bank.date || cat.txn_date),
    authorizedDate: dateOnly(bank.authorized_date),
    postedAt: cat.posted_at || qbo.posted_at || null,
    reconciledAt: cat.reconciled_at || null,
    description: bank.name || cat.txn_name || "",
    originalName: bank.name || "",
    merchantName: bank.merchant_name || null,
    merchantEntityId: bank.merchant_entity_id || null,
    counterpartyName: bank.counterparty_name || null,
    amount,
    signedAmount,
    absoluteAmount: Math.abs(signedAmount),
    direction: bank.direction || deriveDirection(signedAmount),
    plaidAccountId: bank.plaid_account_id || null,
    plaidTransactionId: bank.plaid_transaction_id || null,
    paymentChannel: bank.payment_channel || null,
    transactionType: bank.transaction_type || null,
    checkNumber: bank.check_number || cat.meta?.check_number || null,
    bookkeepingCategory: gl.qboAccountName,
    categoryPrimary: bank.category_primary || null,
    categoryDetailed: bank.category_detailed || null,
    qboTxnId,
    qboTxnType,
    categorizationQboTxnId: cat.qbo_txn_id || null,
    categorizationQboTxnType: cat.qbo_txn_type || null,
    qboReceiptId: qbo.id || null,
    qboReceiptStatus: qbo.status || null,
    qboReceiptTxnId: qbo.qbo_txn_id || null,
    qboReceiptTxnType: qbo.qbo_txn_type || null,
    qboPostStatus: qbo.status || cat.status || null,
    qboPostedTransactionId: qbo.id || null,
    qboAccountId: gl.qboAccountId,
    qboAccountName: gl.qboAccountName,
    qboAccountType: gl.qboAccountType,
    qboAccountSubtype: gl.qboAccountSubtype,
    normalizedQboAccountName: gl.normalizedQboAccountName,
    normalizedQboAccountType: gl.normalizedQboAccountType,
    normalizedQboAccountSubtype: gl.normalizedQboAccountSubtype,
    qboEntityType: bank.qbo_entity_type || null,
    qboEntityId: bank.qbo_entity_id || null,
    categorizationStatus: cat.status || null,
    categorizationConfidence: cat.confidence ?? null,
    categorizationReason: cat.reason || null,
    decidedBy: cat.decided_by || null,
    decidedAt: cat.decided_at || null,
    taxonomyType: cat.meta?.taxonomy_type || null,
    suggestionSource: cat.meta?.suggestion_source || null,
    location: bank.location || null,
    counterparties: bank.counterparties || null,
    duplicateFingerprint: bank.duplicate_fingerprint || null,
    isArchived: bank.is_archived === true,
    pending: bank.pending === true,
    sourceTruth: {
      bankTransaction: Boolean(bankTransaction),
      categorizationPosted: hasPostedCategorization(categorization),
      qboPostedRecord: hasPostedQboRecord(qboPostedTransaction),
      receiptBackedBizziPost,
      matchedQboIds: cat.qbo_txn_id && qbo.qbo_txn_id ? !qboIdMismatch : null,
    },
    sourceWarnings,
    metadata: {
      ...(allocation ? { qbo_line_allocation: allocation } : {}),
      qbo_account_type: gl.qboAccountType,
      qbo_account_subtype: gl.qboAccountSubtype,
      normalized_qbo_account_name: gl.normalizedQboAccountName,
      normalized_qbo_account_type: gl.normalizedQboAccountType,
      normalized_qbo_account_subtype: gl.normalizedQboAccountSubtype,
    },
    rawRefs: {
      bankTransactionId: bank.id || null,
      categorizationId: cat.id || null,
      qboPostedTransactionId: qbo.id || null,
      hasBankRaw: Boolean(bank.raw),
      hasQboPayload: Boolean(qbo.payload),
      hasQboResponse: Boolean(qbo.response),
    },
  };
}

export function hasReceiptBackedBizziPost({ categorization = {}, qboPostedTransaction = {} } = {}) {
  if (!hasPostedQboRecord(qboPostedTransaction)) return false;
  const receiptQboId = String(qboPostedTransaction.qbo_txn_id || "").trim();
  const categorizationQboId = String(categorization.qbo_txn_id || "").trim();
  return !categorizationQboId || categorizationQboId === receiptQboId;
}

function finiteNumber(value) {
  const n = Number(value || 0);
  return Number.isFinite(n) ? n : 0;
}

function deriveDirection(signedAmount) {
  if (signedAmount < 0) return "OUTFLOW";
  if (signedAmount > 0) return "INFLOW";
  return "UNKNOWN";
}

function dateOnly(value) {
  return value ? String(value).slice(0, 10) : null;
}
