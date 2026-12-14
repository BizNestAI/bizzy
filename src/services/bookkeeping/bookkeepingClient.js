/* global process */
import { apiUrl, safeFetch } from "../../utils/safeFetch";
import {
  getPersistedClarificationRequestIds,
  humanizeClarificationSubmitError,
  isClarificationAnswerPersisted,
  summarizeClarificationSubmitFailure,
} from "./clarificationSubmitResult.js";
import { normalizeExpectedQboAccountCreationResult } from "./qboAccountCreationErrors.js";

export {
  getPersistedClarificationRequestIds,
  humanizeClarificationSubmitError,
  isClarificationAnswerPersisted,
  summarizeClarificationSubmitFailure,
};

function withBizHeaders(businessId, headers = {}) {
  const h = new Headers(headers);
  if (businessId) h.set("x-business-id", businessId);
  return h;
}

export async function getAccounts(businessId) {
  return safeFetch(apiUrl("/api/bookkeeping/accounts"), {
    method: "GET",
    headers: withBizHeaders(businessId),
  });
}

export async function getTransactions(businessId, params = {}, options = {}) {
  const search = new URLSearchParams();
  Object.entries(params || {}).forEach(([k, v]) => {
    if (v !== undefined && v !== null && v !== "") search.set(k, v);
  });
  const qs = search.toString() ? `?${search.toString()}` : "";
  const res = await safeFetch(apiUrl(`/api/bookkeeping/transactions${qs}`), {
    method: "GET",
    headers: withBizHeaders(businessId),
    signal: options.signal,
    timeoutMs: options.timeoutMs ?? 20000,
  });
  if (Array.isArray(res)) return res;
  return res || { rows: [] };
}

export async function saveTransactionResolution(businessId, transactionId, resolution) {
  return safeFetch(apiUrl(`/api/bookkeeping/transactions/${encodeURIComponent(transactionId)}/resolution`), {
    method: "PUT",
    headers: withBizHeaders(businessId, { "Content-Type": "application/json" }),
    body: JSON.stringify({ business_id: businessId, resolution }),
  });
}

export async function saveCreditCardInflowResolution(businessId, transactionId, resolution, details = {}) {
  return safeFetch(apiUrl(`/api/bookkeeping/transactions/${encodeURIComponent(transactionId)}/credit-card-inflow-resolution`), {
    method: "PUT",
    headers: withBizHeaders(businessId, { "Content-Type": "application/json" }),
    body: JSON.stringify({
      business_id: businessId,
      resolution,
      selected_qbo_account_id: details.selectedQboAccountId || null,
      selected_qbo_account_name: details.selectedQboAccountName || null,
      linked_original_transaction_id: details.linkedOriginalTransactionId || null,
      standalone_refund_acknowledged: details.standaloneRefundAcknowledged === true,
      matched_account_id: details.matchedAccountId || null,
      matched_qbo_transaction_id: details.matchedQboTransactionId || null,
    }),
  });
}

export async function getOperatorRequests(businessId, params = {}) {
  const search = new URLSearchParams();
  Object.entries(params || {}).forEach(([k, v]) => {
    if (v !== undefined && v !== null && v !== "") search.set(k, v);
  });
  const qs = search.toString() ? `?${search.toString()}` : "";
  const res = await safeFetch(apiUrl(`/api/bookkeeping/operator-requests${qs}`), {
    method: "GET",
    headers: withBizHeaders(businessId),
  });
  return res || { rows: [], outstanding_count: 0 };
}

export async function getOperatorRequestSummary(businessId) {
  const res = await safeFetch(apiUrl("/api/bookkeeping/operator-requests/summary"), {
    method: "GET",
    headers: withBizHeaders(businessId),
  });
  return res?.summary || null;
}

export async function getTransactionCounts(businessId, params = {}) {
  const search = new URLSearchParams();
  Object.entries(params || {}).forEach(([k, v]) => {
    if (v !== undefined && v !== null && v !== "") search.set(k, v);
  });
  const qs = search.toString() ? `?${search.toString()}` : "";
  const res = await safeFetch(apiUrl(`/api/bookkeeping/transactions/counts${qs}`), {
    method: "GET",
    headers: withBizHeaders(businessId),
  });
  return res?.counts || { needs_review: 0, handled: 0, posted: 0, matched: 0, pending: 0 };
}

export async function runPostingNow(businessId, options = {}) {
  const res = await safeFetch(apiUrl("/api/bookkeeping/posting/run"), {
    method: "POST",
    headers: withBizHeaders(businessId, { "Content-Type": "application/json" }),
    body: JSON.stringify({ business_id: businessId, force: options.force === true }),
  });
  if (res && res.ok === false) {
    throw new Error(res.summary?.error || res.message || res.error || "posting_run_failed");
  }
  return res;
}

export async function postTransactionToQuickBooks(businessId, transactionId, options = {}) {
  const res = await safeFetch(apiUrl(`/api/bookkeeping/posting/transactions/${encodeURIComponent(transactionId)}`), {
    method: "POST",
    headers: withBizHeaders(businessId, { "Content-Type": "application/json" }),
    body: JSON.stringify({
      business_id: businessId,
      ...(options.duplicateCheckOverrideToken
        ? { duplicate_check_override_token: options.duplicateCheckOverrideToken }
        : {}),
      ...(options.confirmPostAnyway === true ? { confirm_post_anyway: true } : {}),
      ...(options.duplicateChallengeId ? { duplicate_challenge_id: options.duplicateChallengeId } : {}),
      ...(options.operationId ? { operation_id: options.operationId } : {}),
      ...(options.childOperationId ? { child_operation_id: options.childOperationId } : {}),
    }),
  });
  if (res && res.ok === false) {
    throw new Error(res.message || res.error || "manual_post_failed");
  }
  return res;
}

export async function linkExistingQuickBooksTransaction(businessId, transactionId, candidate = {}) {
  return safeFetch(apiUrl(`/api/bookkeeping/posting/transactions/${encodeURIComponent(transactionId)}/link-existing`), {
    method: "POST",
    headers: withBizHeaders(businessId, { "Content-Type": "application/json" }),
    body: JSON.stringify({
      business_id: businessId,
      qbo_txn_id: candidate.qbo_txn_id,
      qbo_txn_type: candidate.qbo_txn_type,
    }),
  });
}

export async function inspectIncomingDepositMatch(businessId, transactionId, { persist = true } = {}) {
  const params = new URLSearchParams();
  if (businessId) params.set("business_id", businessId);
  if (persist === false) params.set("persist", "false");
  const qs = params.toString() ? `?${params.toString()}` : "";
  return safeFetch(apiUrl(`/api/bookkeeping/incoming-deposit-matches/${encodeURIComponent(transactionId)}${qs}`), {
    method: "GET",
    headers: withBizHeaders(businessId),
  });
}

export async function recordIncomingDepositAsNewIncome(businessId, transactionId, {
  selectedQboAccountId,
  duplicateOverrideConfirmed = false,
  idempotencyKey = null,
} = {}) {
  return safeFetch(apiUrl(`/api/bookkeeping/incoming-deposit-matches/${encodeURIComponent(transactionId)}/record-new-income`), {
    method: "POST",
    headers: withBizHeaders(businessId, {
      "Content-Type": "application/json",
      ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
    }),
    body: JSON.stringify({
      business_id: businessId,
      resolution: "create_new_income",
      selected_qbo_account_id: selectedQboAccountId,
      duplicate_override_confirmed: duplicateOverrideConfirmed,
      idempotency_key: idempotencyKey,
    }),
  });
}

export async function refreshIncomingDepositMatch(businessId, transactionId) {
  return safeFetch(apiUrl(`/api/bookkeeping/incoming-deposit-matches/${encodeURIComponent(transactionId)}/refresh`), {
    method: "POST",
    headers: withBizHeaders(businessId, { "Content-Type": "application/json" }),
    body: JSON.stringify({ business_id: businessId }),
  });
}

export async function confirmIncomingDepositMatch(businessId, transactionId, matchId, { expectedBankUpdatedAt = null, qboEntityId = null, qboEntityType = null, qboEntities = [] } = {}) {
  const res = await safeFetch(apiUrl(`/api/bookkeeping/incoming-deposit-matches/${encodeURIComponent(transactionId)}/${encodeURIComponent(matchId)}/confirm`), {
    method: "POST",
    headers: withBizHeaders(businessId, {
      "Content-Type": "application/json",
      "Idempotency-Key": `incoming-deposit-confirm-${transactionId}-${matchId}-${qboEntityId || "primary"}`,
    }),
    body: JSON.stringify({ business_id: businessId, resolution: "match_existing_qbo", expected_bank_updated_at: expectedBankUpdatedAt, qbo_entity_id: qboEntityId, qbo_entity_type: qboEntityType, qbo_entities: qboEntities }),
  });
  if (res && res.ok === false) throw new Error(res.message || res.error || "incoming_deposit_match_confirm_failed");
  return res;
}

export async function rejectIncomingDepositMatch(businessId, transactionId, matchId) {
  const res = await safeFetch(apiUrl(`/api/bookkeeping/incoming-deposit-matches/${encodeURIComponent(transactionId)}/${encodeURIComponent(matchId)}/reject`), {
    method: "POST",
    headers: withBizHeaders(businessId, { "Content-Type": "application/json" }),
    body: JSON.stringify({ business_id: businessId }),
  });
  if (res && res.ok === false) throw new Error(res.message || res.error || "incoming_deposit_match_reject_failed");
  return res;
}

export async function undoIncomingDepositMatch(businessId, transactionId, matchId, { expectedBankUpdatedAt = null } = {}) {
  const res = await safeFetch(apiUrl(`/api/bookkeeping/incoming-deposit-matches/${encodeURIComponent(transactionId)}/${encodeURIComponent(matchId)}/undo`), {
    method: "POST",
    headers: withBizHeaders(businessId, {
      "Content-Type": "application/json",
      "Idempotency-Key": `incoming-deposit-undo-${transactionId}-${matchId}`,
    }),
    body: JSON.stringify({ business_id: businessId, expected_bank_updated_at: expectedBankUpdatedAt }),
  });
  if (res && res.ok === false) throw new Error(res.message || res.error || "incoming_deposit_match_undo_failed");
  return res;
}

export async function getAutoPostStatus(businessId, { handledAdmissionVersion = null } = {}) {
  const url=apiUrl("/api/bookkeeping/posting/auto-post");
  return safeFetch(handledAdmissionVersion===2?`${url}?handled_admission_version=2`:url, {
    method: "GET",
    cache: "no-store",
    headers: withBizHeaders(businessId),
  });
}

export async function updateAutoPostStatus(
  businessId,
  { enabled, confirmBacklog = false, scopeMode = null, effectiveDate = null, previewAcknowledged = false, previewFingerprint = null, handledAdmissionVersion = null, admissionPreview = null } = {}
) {
  let res;
  try {
    res = await safeFetch(apiUrl("/api/bookkeeping/posting/auto-post"), {
      method: "PATCH",
      headers: withBizHeaders(businessId, { "Content-Type": "application/json" }),
      body: JSON.stringify({
        business_id: businessId,
        enabled: enabled === true,
        confirm_backlog: confirmBacklog === true,
        scope_mode: scopeMode,
        effective_date: effectiveDate,
        preview_acknowledged: previewAcknowledged === true,
        preview_fingerprint: previewFingerprint,
        ...(handledAdmissionVersion === 2 ? { handled_admission_version: 2 } : {}),
        ...(handledAdmissionVersion === 2 && admissionPreview ? { admission_preview: admissionPreview } : {}),
      }),
    });
  } catch (err) {
    const body = err?.body || {};
    if (handledAdmissionVersion === 2 && Object.prototype.hasOwnProperty.call(body,"auto_post_to_quickbooks")) return body;
    if (err?.status === 409 && body?.requires_confirmation) {
      const wrapped = new Error(body.message || body.error || "auto_post_backlog_confirmation_required");
      wrapped.code = body.error || "auto_post_backlog_confirmation_required";
      wrapped.requiresConfirmation = true;
      wrapped.handledBacklogCount = Number(body.handled_backlog_count || 0);
      throw wrapped;
    }
    throw err;
  }
  // A v2 response describes the persisted policy even when admission failed.
  if (handledAdmissionVersion === 2 && res && Object.prototype.hasOwnProperty.call(res,"auto_post_to_quickbooks")) return res;
  if (res && res.ok === false) {
    const err = new Error(res.message || res.error || "auto_post_update_failed");
    err.code = res.error || null;
    err.requiresConfirmation = res.requires_confirmation === true;
    err.handledBacklogCount = Number(res.handled_backlog_count || 0);
    throw err;
  }
  return res;
}

export async function previewAutoPostAdmissionScope(businessId, { effectiveDate } = {}) {
  const query = new URLSearchParams({ effective_date: effectiveDate || "" });
  return safeFetch(apiUrl(`/api/bookkeeping/posting/auto-post/scope-preview?${query}`), {
    method: "GET", cache: "no-store", headers: withBizHeaders(businessId),
  });
}

export async function previewAutoPostBacklogScope(businessId, { effectiveDate = null, rangeStart = null, rangeEnd = null } = {}) {
  const params = new URLSearchParams();
  if (businessId) params.set("business_id", businessId);
  if (effectiveDate) params.set("effective_date", effectiveDate);
  if (rangeStart || effectiveDate) params.set("range_start", rangeStart || effectiveDate);
  if (rangeEnd) params.set("range_end", rangeEnd);
  const suffix = params.toString() ? `?${params.toString()}` : "";
  return safeFetch(apiUrl(`/api/bookkeeping/posting/backlog/preview${suffix}`), {
    method: "GET",
    cache: "no-store",
    headers: withBizHeaders(businessId),
  });
}

export async function getPostingBacklogSummary(businessId, { effectiveDate = null, rangeStart = null, rangeEnd = null } = {}) {
  const params = new URLSearchParams();
  if (businessId) params.set("business_id", businessId);
  if (effectiveDate) params.set("effective_date", effectiveDate);
  if (rangeStart || effectiveDate) params.set("range_start", rangeStart || effectiveDate);
  if (rangeEnd) params.set("range_end", rangeEnd);
  const suffix = params.toString() ? `?${params.toString()}` : "";
  return safeFetch(apiUrl(`/api/bookkeeping/posting/backlog/summary${suffix}`), {
    method: "GET",
    cache: "no-store",
    headers: withBizHeaders(businessId),
  });
}

export async function getPostingBacklogMerchantGroups(businessId, { effectiveDate = null, rangeStart = null, rangeEnd = null, limit = 50 } = {}) {
  const params = new URLSearchParams();
  if (businessId) params.set("business_id", businessId);
  if (effectiveDate) params.set("effective_date", effectiveDate);
  if (rangeStart || effectiveDate) params.set("range_start", rangeStart || effectiveDate);
  if (rangeEnd) params.set("range_end", rangeEnd);
  if (limit) params.set("limit", String(limit));
  const suffix = params.toString() ? `?${params.toString()}` : "";
  return safeFetch(apiUrl(`/api/bookkeeping/posting/backlog/merchant-groups${suffix}`), {
    method: "GET",
    cache: "no-store",
    headers: withBizHeaders(businessId),
  });
}

export async function approvePostingBacklogMerchantGroup(businessId, payload = {}) {
  return safeFetch(apiUrl("/api/bookkeeping/posting/backlog/merchant-groups/approve"), {
    method: "POST",
    headers: withBizHeaders(businessId, {
      "Content-Type": "application/json",
      "Idempotency-Key": payload.idempotency_key || `merchant-group-${payload.group_snapshot_token || Date.now()}`,
    }),
    body: JSON.stringify({ business_id: businessId, ...payload }),
  });
}

export async function postReadyPostingBacklogTransactions(businessId, transactionIds = []) {
  return safeFetch(apiUrl("/api/bookkeeping/posting/backlog/post-ready"), {
    method: "POST",
    headers: withBizHeaders(businessId, {
      "Content-Type": "application/json",
      "Idempotency-Key": `post-ready-${transactionIds.slice().sort().join("-") || "all"}`,
    }),
    body: JSON.stringify({ business_id: businessId, transaction_ids: transactionIds }),
  });
}

export async function getQboCoa(businessId) {
  return safeFetch(apiUrl("/api/bookkeeping/qbo/coa"), {
    method: "GET",
    cache: "no-store",
    headers: withBizHeaders(businessId),
  });
}

export async function getQboAccountTypes(businessId) {
  return safeFetch(apiUrl("/api/bookkeeping/qbo/account-types"), {
    method: "GET",
    headers: withBizHeaders(businessId),
  });
}

export async function createQboAccount(businessId, payload = {}) {
  try {
    return await safeFetch(apiUrl("/api/bookkeeping/qbo/accounts"), {
      method: "POST",
      headers: withBizHeaders(businessId, { "Content-Type": "application/json" }),
      body: JSON.stringify({ business_id: businessId, ...payload }),
    });
  } catch (err) {
    const expected = normalizeExpectedQboAccountCreationResult(err);
    if (expected) return expected;
    throw err;
  }
}

export async function approveTransactions(businessId, items = []) {
  const payload = { business_id: businessId, items };
  if (process.env.NODE_ENV !== "production") {
    console.log("[bookkeepingClient] approve payload", payload);
  }
  const res = await safeFetch(apiUrl("/api/bookkeeping/approve"), {
    method: "POST",
    headers: withBizHeaders(businessId, { "Content-Type": "application/json" }),
    body: JSON.stringify(payload),
  });
  if (process.env.NODE_ENV !== "production") {
    console.log("[bookkeepingClient] approve response", res);
  }
  if (res && res.ok === false) {
    throw new Error(res.message || res.error || "approve_failed");
  }
  return res;
}

export async function undoTransaction(businessId, txnId) {
  const payload = { business_id: businessId, txnId };
  if (process.env.NODE_ENV !== "production") {
    console.log("[bookkeepingClient] undo payload", payload);
  }
  const res = await safeFetch(apiUrl("/api/bookkeeping/undo"), {
    method: "POST",
    headers: withBizHeaders(businessId, { "Content-Type": "application/json" }),
    body: JSON.stringify(payload),
  });
  if (process.env.NODE_ENV !== "production") {
    console.log("[bookkeepingClient] undo response", res);
  }
  if (res && res.ok === false) {
    throw new Error(res.message || res.error || "undo_failed");
  }
  return res;
}

export async function rejectCreditCardPayment(businessId, txnId) {
  const payload = { business_id: businessId, txnId };
  const res = await safeFetch(apiUrl("/api/bookkeeping/credit-card-payments/reject"), {
    method: "POST",
    headers: withBizHeaders(businessId, { "Content-Type": "application/json" }),
    body: JSON.stringify(payload),
  });
  if (res && res.ok === false) {
    throw new Error(res.message || res.error || "cc_payment_reject_failed");
  }
  return res;
}

export async function markCreditCardPayment(businessId, txnId) {
  const payload = { business_id: businessId, txnId, resolution: "match_credit_card_payment" };
  const res = await safeFetch(apiUrl("/api/bookkeeping/credit-card-payments/mark"), {
    method: "POST",
    headers: withBizHeaders(businessId, { "Content-Type": "application/json" }),
    body: JSON.stringify(payload),
  });
  if (res && res.ok === false) {
    throw new Error(res.message || res.error || "cc_payment_mark_failed");
  }
  return res;
}

export async function confirmCreditCardPaymentMatch(businessId, txnId, targetQboAccountId, targetTransactionId = null, options = {}) {
  const payload = { business_id: businessId, target_qbo_account_id: targetQboAccountId };
  if (targetTransactionId) payload.target_transaction_id = targetTransactionId;
  if (options.expectedCandidateVersion) payload.expected_candidate_version = options.expectedCandidateVersion;
  if (options.idempotencyKey) payload.idempotency_key = options.idempotencyKey;
  const correlationId = options.correlationId || globalThis.crypto?.randomUUID?.() || `cc-match-${Date.now()}`;
  const requestDispatchedAt = performance.now();
  const res = await safeFetch(apiUrl(`/api/bookkeeping/credit-card-payments/${encodeURIComponent(txnId)}/confirm-match`), {
    method: "POST",
    headers: withBizHeaders(businessId, {
      "Content-Type": "application/json",
      "Idempotency-Key": options.idempotencyKey || correlationId,
      "x-correlation-id": correlationId,
    }),
    body: JSON.stringify(payload),
  });
  if (res && res.ok === false) {
    const err = new Error(res.message || res.error || "cc_payment_confirm_match_failed");
    err.code = res.error || null;
    err.body = res;
    throw err;
  }
  return {
    ...res,
    correlation_id: res?.correlation_id || correlationId,
    timings_ms: {
      ...(res?.timings_ms || {}),
      client_request_to_response_ms: performance.now() - requestDispatchedAt,
    },
  };
}

export async function discoverCreditCardPaymentMatch(businessId, txnId, targetQboAccountId, options = {}) {
  const payload = { business_id: businessId, target_qbo_account_id: targetQboAccountId };
  const res = await safeFetch(apiUrl(`/api/bookkeeping/credit-card-payments/${encodeURIComponent(txnId)}/discover-match`), {
    method: "POST",
    headers: withBizHeaders(businessId, { "Content-Type": "application/json" }),
    body: JSON.stringify(payload),
    signal: options?.signal,
  });
  if (res && res.ok === false) {
    const err = new Error(res.message || res.error || "cc_payment_discover_match_failed");
    err.code = res.error || null;
    err.body = res;
    throw err;
  }
  return res;
}

export async function confirmLoanPaymentSplit(businessId, txnId, split = {}) {
  const payload = { business_id: businessId, split };
  const res = await safeFetch(apiUrl(`/api/bookkeeping/loan-payments/${encodeURIComponent(txnId)}/confirm-split`), {
    method: "POST",
    headers: withBizHeaders(businessId, { "Content-Type": "application/json" }),
    body: JSON.stringify(payload),
  });
  if (res && res.ok === false) {
    const err = new Error(res.message || res.error || "loan_payment_confirm_split_failed");
    err.code = res.error || null;
    err.body = res;
    throw err;
  }
  return res;
}

export async function confirmSplitTransaction(businessId, txnId, split = {}) {
  const payload = { business_id: businessId, resolution: "split_transaction", split };
  const res = await safeFetch(apiUrl(`/api/bookkeeping/transactions/${encodeURIComponent(txnId)}/confirm-split`), {
    method: "POST",
    headers: withBizHeaders(businessId, { "Content-Type": "application/json" }),
    body: JSON.stringify(payload),
  });
  if (res && res.ok === false) {
    const err = new Error(res.message || res.error || "split_transaction_confirm_failed");
    err.code = res.error || null;
    err.body = res;
    throw err;
  }
  return res;
}

export async function treatLoanPaymentAsRegularTransaction(businessId, txnId) {
  const payload = { business_id: businessId };
  const res = await safeFetch(apiUrl(`/api/bookkeeping/loan-payments/${encodeURIComponent(txnId)}/treat-as-regular`), {
    method: "POST",
    headers: withBizHeaders(businessId, { "Content-Type": "application/json" }),
    body: JSON.stringify(payload),
  });
  if (res && res.ok === false) {
    const err = new Error(res.message || res.error || "loan_payment_regular_override_failed");
    err.code = res.error || null;
    err.body = res;
    throw err;
  }
  return res;
}

export async function updateHandledTransaction(businessId, transactionId, payload = {}) {
  const body = {
    ...payload,
    business_id: businessId,
  };
  if (process.env.NODE_ENV !== "production") {
    console.log("[bookkeepingClient] grace edit payload", { transactionId, body });
  }
  const res = await safeFetch(apiUrl(`/api/bookkeeping/transactions/${transactionId}`), {
    method: "PATCH",
    headers: withBizHeaders(businessId, { "Content-Type": "application/json" }),
    body: JSON.stringify(body),
  });
  if (process.env.NODE_ENV !== "production") {
    console.log("[bookkeepingClient] grace edit response", res);
  }
  if (res && res.ok === false) {
    throw new Error(res.message || res.error || "grace_edit_failed");
  }
  return res;
}

export async function excludeTransaction(businessId, transactionId, reason = null, accountId = null, { expectedFeed = null } = {}) {
  return safeFetch(apiUrl(`/api/bookkeeping/transactions/${encodeURIComponent(transactionId)}/exclude`), {
    method: "POST",
    headers: withBizHeaders(businessId, { "Content-Type": "application/json" }),
    body: JSON.stringify({ business_id: businessId, account_id: accountId, reason, expected_feed: expectedFeed }),
  });
}

export async function restoreExcludedTransaction(businessId, transactionId) {
  return safeFetch(apiUrl(`/api/bookkeeping/transactions/${encodeURIComponent(transactionId)}/restore`), {
    method: "POST",
    headers: withBizHeaders(businessId, { "Content-Type": "application/json" }),
    body: JSON.stringify({ business_id: businessId }),
  });
}

export async function suggestTransactions(businessId, payload = {}) {
  const body = {
    business_id: businessId,
    ...payload,
  };
  if (process.env.NODE_ENV !== "production") {
    console.info("[bookkeepingClient] suggest payload", body);
  }
  let res;
  try {
    res = await safeFetch(apiUrl("/api/bookkeeping/suggest"), {
      method: "POST",
      headers: withBizHeaders(businessId, { "Content-Type": "application/json" }),
      body: JSON.stringify(body),
    });
  } catch (err) {
    if (process.env.NODE_ENV !== "production") {
      console.error("[bookkeepingClient] suggest failed", {
        status: err?.status || null,
        url: err?.url || null,
        body: err?.body || null,
        message: err?.message || String(err),
      });
    }
    throw err;
  }
  if (process.env.NODE_ENV !== "production") {
    console.info("[bookkeepingClient] suggest response", res);
  }
  if (res && res.ok === false) {
    throw new Error(res.message || res.error || "suggest_failed");
  }
  return res;
}

export async function reconsiderNeedsReviewTransactions(businessId, payload = {}) {
  const body = {
    business_id: businessId,
    ...payload,
  };
  if (process.env.NODE_ENV !== "production") {
    console.info("[bookkeepingClient] reconsider suggestions payload", body);
  }
  const res = await safeFetch(apiUrl("/api/bookkeeping/suggest/reconsider"), {
    method: "POST",
    headers: withBizHeaders(businessId, { "Content-Type": "application/json" }),
    body: JSON.stringify(body),
  });
  if (process.env.NODE_ENV !== "production") {
    console.info("[bookkeepingClient] reconsider suggestions response", res);
  }
  if (res && res.ok === false) {
    throw new Error(res.message || res.error || "reconsider_failed");
  }
  return res;
}

export async function getBookkeepingProcessingStatus(businessId) {
  const res = await safeFetch(apiUrl("/api/bookkeeping/processing/status"), {
    cache: "no-store",
    headers: withBizHeaders(businessId),
  });
  if (res && res.ok === false) {
    throw new Error(res.message || res.error || "bookkeeping_processing_status_failed");
  }
  return res;
}

export async function retryBookkeepingProcessing(businessId, payload = {}) {
  const res = await safeFetch(apiUrl("/api/bookkeeping/processing/retry"), {
    method: "POST",
    headers: withBizHeaders(businessId, { "Content-Type": "application/json" }),
    body: JSON.stringify({ business_id: businessId, ...payload }),
  });
  if (res && res.ok === false) {
    throw new Error(res.message || res.error || "bookkeeping_processing_retry_failed");
  }
  return res;
}

export async function enrichCounterparties(businessId, payload = {}) {
  const body = {
    business_id: businessId,
    ...payload,
  };
  if (process.env.NODE_ENV !== "production") {
    console.info("[bookkeepingClient] enrich-counterparties payload", body);
  }
  const res = await safeFetch(apiUrl("/api/bookkeeping/enrich-counterparties"), {
    method: "POST",
    headers: withBizHeaders(businessId, { "Content-Type": "application/json" }),
    body: JSON.stringify(body),
  });
  if (process.env.NODE_ENV !== "production") {
    console.info("[bookkeepingClient] enrich-counterparties response", res);
  }
  if (res && res.ok === false) {
    throw new Error(res.message || res.error || "enrich_counterparties_failed");
  }
  return res;
}

export async function triggerPlaidSync(businessId) {
  return safeFetch(apiUrl("/api/integrations/plaid/sync"), {
    method: "POST",
    headers: withBizHeaders(businessId, { "Content-Type": "application/json" }),
    body: JSON.stringify({ business_id: businessId }),
  });
}

export async function disconnectPlaidItem(businessId, plaidItemId) {
  return safeFetch(apiUrl("/api/integrations/plaid/disconnect-item"), {
    method: "POST",
    headers: withBizHeaders(businessId, { "Content-Type": "application/json" }),
    body: JSON.stringify({ business_id: businessId, plaid_item_id: plaidItemId }),
  });
}

export async function disconnectPlaidAccount(businessId, plaidAccountId, expectedVersion = null) {
  const requestId = globalThis.crypto?.randomUUID?.() || `plaid-account-disconnect-${Date.now()}`;
  return safeFetch(apiUrl(`/api/integrations/plaid/accounts/${encodeURIComponent(plaidAccountId)}/disconnect`), {
    method: "POST",
    headers: withBizHeaders(businessId, { "Content-Type": "application/json", "x-idempotency-key": requestId }),
    body: JSON.stringify({ expected_version: expectedVersion }),
  });
}

export async function reconnectPlaidAccount(businessId, plaidAccountId, expectedVersion = null) {
  const requestId = globalThis.crypto?.randomUUID?.() || `plaid-account-reconnect-${Date.now()}`;
  return safeFetch(apiUrl(`/api/integrations/plaid/accounts/${encodeURIComponent(plaidAccountId)}/reconnect`), {
    method: "POST",
    headers: withBizHeaders(businessId, { "Content-Type": "application/json", "x-idempotency-key": requestId }),
    body: JSON.stringify({ expected_version: expectedVersion }),
  });
}

export async function getMappingStatus(businessId) {
  return safeFetch(apiUrl("/api/bookkeeping/mapping-status"), {
    method: "GET",
    headers: withBizHeaders(businessId),
  });
}

export async function getAccountMappings(businessId) {
  return safeFetch(apiUrl("/api/bookkeeping/account-mappings"), {
    method: "GET",
    headers: withBizHeaders(businessId),
  });
}

export async function updateAccountMapping(businessId, payload = {}) {
  const res = await safeFetch(apiUrl("/api/bookkeeping/account-mappings"), {
    method: "POST",
    headers: withBizHeaders(businessId, { "Content-Type": "application/json" }),
    body: JSON.stringify({
      plaid_account_id: payload.plaid_account_id || payload.plaidAccountId,
      qbo_account_id: payload.qbo_account_id || payload.qboAccountId,
      qbo_account_name: payload.qbo_account_name || payload.qboAccountName,
      qbo_account_type: payload.qbo_account_type || payload.qboAccountType,
    }),
  });
  if (res && res.ok === false) {
    throw new Error(res.message || res.error || "account_mapping_update_failed");
  }
  return res;
}

export async function getReconciliationStatus(businessId, opts = {}) {
  const search = new URLSearchParams();
  if (opts.details) search.set("details", "1");
  const qs = search.toString() ? `?${search.toString()}` : "";
  return safeFetch(apiUrl(`/api/bookkeeping/reconciliation-status${qs}`), {
    method: "GET",
    headers: withBizHeaders(businessId),
  });
}

export async function runReconciliationStatus(businessId) {
  return safeFetch(apiUrl("/api/bookkeeping/reconciliation-status/run"), {
    method: "POST",
    headers: withBizHeaders(businessId, { "Content-Type": "application/json" }),
  });
}

export async function getReconciledTransactions(businessId, params = {}) {
  const search = new URLSearchParams();
  Object.entries(params || {}).forEach(([k, v]) => {
    if (v !== undefined && v !== null && v !== "") search.set(k, v);
  });
  const qs = search.toString() ? `?${search.toString()}` : "";
  return safeFetch(apiUrl(`/api/bookkeeping/reconciled-transactions${qs}`), {
    method: "GET",
    headers: withBizHeaders(businessId),
  });
}

export async function runReconciliations(businessId, body = {}) {
  return safeFetch(apiUrl("/api/bookkeeping/reconciliations/run"), {
    method: "POST",
    headers: withBizHeaders(businessId, { "Content-Type": "application/json" }),
    body: JSON.stringify(body || {}),
  });
}

export async function getReconciliationsStatus(businessId) {
  return safeFetch(apiUrl("/api/bookkeeping/reconciliations/status"), {
    method: "GET",
    headers: withBizHeaders(businessId),
  });
}

export async function getReconciliationsTransactions(businessId, params = {}) {
  const search = new URLSearchParams();
  Object.entries(params || {}).forEach(([k, v]) => {
    if (v !== undefined && v !== null && v !== "") search.set(k, String(v));
  });
  const qs = search.toString() ? `?${search.toString()}` : "";
  return safeFetch(apiUrl(`/api/bookkeeping/reconciliations/transactions${qs}`), {
    method: "GET",
    headers: withBizHeaders(businessId),
  });
}

export async function getReconciliationsMonths(businessId, params = {}) {
  const search = new URLSearchParams();
  if (params.limit) search.set("limit", String(params.limit));
  if (params.before) search.set("before", String(params.before));
  const qs = search.toString() ? `?${search.toString()}` : "";
  return safeFetch(apiUrl(`/api/bookkeeping/reconciliations/months${qs}`), {
    method: "GET",
    headers: withBizHeaders(businessId),
  });
}

export async function getReconciliationsRuns(businessId, params = {}) {
  const search = new URLSearchParams();
  if (params.limit) search.set("limit", String(params.limit));
  const qs = search.toString() ? `?${search.toString()}` : "";
  return safeFetch(apiUrl(`/api/bookkeeping/reconciliations/runs${qs}`), {
    method: "GET",
    headers: withBizHeaders(businessId),
  });
}

export async function getClarificationRequests(businessId, params = {}) {
  const search = new URLSearchParams();
  if (params.limit) search.set("limit", String(params.limit));
  const qs = search.toString() ? `?${search.toString()}` : "";
  return safeFetch(apiUrl(`/api/bookkeeping/clarifications${qs}`), {
    method: "GET",
    headers: withBizHeaders(businessId),
  });
}

export async function submitClarificationAnswers(businessId, payload = {}) {
  const body = {
    business_id: businessId,
    answers: payload.answers || [],
  };
  let res;
  try {
    res = await safeFetch(apiUrl(`/api/bookkeeping/clarifications/submit`), {
      method: "POST",
      headers: withBizHeaders(businessId, { "Content-Type": "application/json" }),
      body: JSON.stringify(body),
    });
  } catch (err) {
    const wrapped = new Error(humanizeClarificationSubmitError(err?.body?.error || err?.message || "clarifications_submit_failed"));
    wrapped.code = err?.body?.error || null;
    wrapped.status = err?.status || null;
    wrapped.body = err?.body || null;
    wrapped.rows = Array.isArray(err?.body?.rows) ? err.body.rows : [];
    throw wrapped;
  }
  if (res && res.ok === false && res.outcome !== "partial_success") {
    const err = new Error(humanizeClarificationSubmitError(res.error || "clarifications_submit_failed"));
    err.code = res.error || null;
    err.body = res;
    err.rows = Array.isArray(res.rows) ? res.rows : [];
    throw err;
  }
  return res;
}


export async function snoozeClarifications(businessId, payload = {}) {
  const body = {
    business_id: businessId,
    request_ids: payload.request_ids || payload.ids || [],
    hours: payload.hours || 24,
  };
  const res = await safeFetch(apiUrl(`/api/bookkeeping/clarifications/snooze`), {
    method: "POST",
    headers: withBizHeaders(businessId, { "Content-Type": "application/json" }),
    body: JSON.stringify(body),
  });
  if (res && res.ok === false) {
    throw new Error(res.message || res.error || "clarifications_snooze_failed");
  }
  return res;
}

const plaidStatusPrefetches = new Map();

function requestPlaidStatus(businessId) {
  return safeFetch(apiUrl("/api/integrations/plaid/status"), {
    method: "GET",
    headers: withBizHeaders(businessId),
  });
}

export function prefetchPlaidStatus(businessId) {
  if (!businessId) return Promise.resolve(null);
  if (!plaidStatusPrefetches.has(businessId)) {
    const request = requestPlaidStatus(businessId).finally(() => {
      globalThis.setTimeout?.(() => plaidStatusPrefetches.delete(businessId), 15000);
    });
    plaidStatusPrefetches.set(businessId, request);
  }
  return plaidStatusPrefetches.get(businessId);
}

export async function getPlaidStatus(businessId, { fresh = false } = {}) {
  if (fresh) {
    plaidStatusPrefetches.delete(businessId);
    return requestPlaidStatus(businessId);
  }
  return plaidStatusPrefetches.get(businessId) || requestPlaidStatus(businessId);
}

export async function disconnectPlaid(businessId, payload = {}) {
  const body = {
    business_id: businessId,
  };
  if (payload?.deleteData) body.deleteData = true;
  return safeFetch(apiUrl("/api/integrations/plaid/disconnect"), {
    method: "POST",
    headers: withBizHeaders(businessId, { "Content-Type": "application/json" }),
    body: JSON.stringify(body),
  });
}

export async function createPlaidLinkToken(businessId) {
  return safeFetch(apiUrl("/api/integrations/plaid/link-token"), {
    method: "POST",
    headers: withBizHeaders(businessId, { "Content-Type": "application/json" }),
    body: JSON.stringify({ business_id: businessId }),
  });
}

export async function createPlaidUpdateLinkToken(businessId, plaidItemId) {
  return safeFetch(apiUrl(`/api/integrations/plaid/items/${encodeURIComponent(plaidItemId)}/update-link-token`), {
    method: "POST",
    headers: withBizHeaders(businessId, { "Content-Type": "application/json" }),
    body: JSON.stringify({}),
  });
}

export async function completePlaidRepair(businessId, plaidItemId) {
  return safeFetch(apiUrl(`/api/integrations/plaid/items/${encodeURIComponent(plaidItemId)}/repair-complete`), {
    method: "POST",
    headers: withBizHeaders(businessId, { "Content-Type": "application/json" }),
    body: JSON.stringify({}),
  });
}

export async function getPlaidRecoveryStatus(businessId, plaidItemId) {
  return safeFetch(apiUrl(`/api/integrations/plaid/items/${encodeURIComponent(plaidItemId)}/recovery-status`), { method: "GET", headers: withBizHeaders(businessId) });
}

export async function bootstrapPlaidRecoveryState(businessId, plaidItemId) {
  return safeFetch(apiUrl(`/api/integrations/plaid/items/${encodeURIComponent(plaidItemId)}/recovery-bootstrap`), {
    method: "POST", headers: withBizHeaders(businessId, { "Content-Type": "application/json" }), body: JSON.stringify({}),
  });
}

export async function selectPlaidReplacementRecoveryAccount(businessId, plaidItemId, plaidAccountId) {
  return safeFetch(apiUrl(`/api/integrations/plaid/items/${encodeURIComponent(plaidItemId)}/recovery-account`), {
    method: "POST", headers: withBizHeaders(businessId, { "Content-Type": "application/json" }),
    body: JSON.stringify({ plaid_account_id: plaidAccountId }),
  });
}

export async function preparePlaidRecoveryPreview(businessId, plaidItemId, cutoffDate) {
  return safeFetch(apiUrl(`/api/integrations/plaid/items/${encodeURIComponent(plaidItemId)}/recovery-preview`), {
    method: "POST", headers: withBizHeaders(businessId, { "Content-Type": "application/json" }), body: JSON.stringify({ cutoff_date: cutoffDate }),
  });
}

export async function confirmPlaidReplacementLineage(businessId, plaidItemId, payload) {
  return safeFetch(apiUrl(`/api/integrations/plaid/items/${encodeURIComponent(plaidItemId)}/confirm-lineage`), {
    method: "POST", headers: withBizHeaders(businessId, { "Content-Type": "application/json" }), body: JSON.stringify(payload),
  });
}

export async function getPlaidRecoveryBatchRows(businessId, plaidItemId, batchId, params = {}) {
  const qs = new URLSearchParams();
  Object.entries(params).forEach(([key, value]) => { if (value !== undefined && value !== null && value !== "") qs.set(key, value); });
  return safeFetch(apiUrl(`/api/integrations/plaid/items/${encodeURIComponent(plaidItemId)}/recovery-batches/${encodeURIComponent(batchId)}/rows?${qs}`), { method: "GET", headers: withBizHeaders(businessId) });
}

export async function rebuildPlaidRecoveryPreview(businessId, plaidItemId, batchId, idempotencyKey) {
  return safeFetch(apiUrl(`/api/integrations/plaid/items/${encodeURIComponent(plaidItemId)}/recovery-batches/${encodeURIComponent(batchId)}/rebuild`), {
    method: "POST", headers: withBizHeaders(businessId, { "Content-Type": "application/json" }),
    body: JSON.stringify({ idempotency_key: idempotencyKey }),
  });
}

export async function admitPlaidRecoveryBatch(businessId, plaidItemId, batchId, selectedRowIds) {
  return safeFetch(apiUrl(`/api/integrations/plaid/items/${encodeURIComponent(plaidItemId)}/recovery-batches/${encodeURIComponent(batchId)}/admit`), {
    method: "POST", headers: withBizHeaders(businessId, { "Content-Type": "application/json" }), body: JSON.stringify({ selected_row_ids: selectedRowIds }),
  });
}

export async function releasePlaidRecoveryHold(businessId, batchId, confirmation = {}) {
  return safeFetch(apiUrl(`/api/integrations/plaid/recovery-batches/${encodeURIComponent(batchId)}/release-posting-hold`), {
    method: "POST", headers: withBizHeaders(businessId, { "Content-Type": "application/json" }),
    body: JSON.stringify({ confirm_release: confirmation.confirm_release === true }),
  });
}

export async function exchangePlaidPublicToken(businessId, public_token, metadata = null, link_session = null) {
  return safeFetch(apiUrl("/api/integrations/plaid/exchange"), {
    method: "POST",
    headers: withBizHeaders(businessId, { "Content-Type": "application/json" }),
    body: JSON.stringify({ business_id: businessId, public_token, metadata, link_session }),
  });
}

export async function getQboCoaCreations(businessId, params = {}) {
  const search = new URLSearchParams();
  if (params.limit) search.set("limit", String(params.limit));
  const qs = search.toString() ? `?${search.toString()}` : "";
  return safeFetch(apiUrl(`/api/bookkeeping/qbo/coa-creations${qs}`), {
    method: "GET",
    headers: withBizHeaders(businessId),
  });
}

export async function getCanonicalQboCoa(businessId, params = {}) {
  const search = new URLSearchParams();
  if (params.month) search.set("month", String(params.month));
  const qs = search.toString() ? `?${search.toString()}` : "";
  return safeFetch(apiUrl(`/api/bookkeeping/qbo/canonical-coa${qs}`), {
    method: "GET",
    headers: withBizHeaders(businessId),
  });
}

export async function approveExistingCanonicalQboAccount(businessId, canonicalKey, body = {}) {
  return safeFetch(apiUrl(`/api/bookkeeping/qbo/canonical-coa/${encodeURIComponent(canonicalKey)}/use-existing`), {
    method: "POST",
    headers: withBizHeaders(businessId, { "Content-Type": "application/json" }),
    body: JSON.stringify(body || {}),
  });
}

export async function createPreferredCanonicalQboAccount(businessId, canonicalKey, body = {}) {
  return safeFetch(apiUrl(`/api/bookkeeping/qbo/canonical-coa/${encodeURIComponent(canonicalKey)}/create-preferred`), {
    method: "POST",
    headers: withBizHeaders(businessId, { "Content-Type": "application/json" }),
    body: JSON.stringify(body || {}),
  });
}

export async function getQboPaymentAccounts(businessId, { refresh = false } = {}) {
  return safeFetch(apiUrl(`/api/bookkeeping/qbo/payment-accounts${refresh ? "/refresh" : ""}`), {
    method: refresh ? "POST" : "GET",
    headers: withBizHeaders(businessId),
  });
}

export async function ensureQboPaymentAccount(businessId, plaidAccountId) {
  return safeFetch(apiUrl("/api/bookkeeping/qbo/payment-accounts/ensure"), {
    method: "POST",
    headers: withBizHeaders(businessId, { "Content-Type": "application/json" }),
    body: JSON.stringify({ plaid_account_id: plaidAccountId }),
  });
}

export async function createQboCoaAccount(businessId, body = {}) {
  return safeFetch(apiUrl("/api/bookkeeping/qbo/coa-create"), {
    method: "POST",
    headers: withBizHeaders(businessId, { "Content-Type": "application/json" }),
    body: JSON.stringify(body || {}),
  });
}

export async function getQboVendorCreations(businessId, params = {}) {
  const search = new URLSearchParams();
  if (params.limit) search.set("limit", String(params.limit));
  const qs = search.toString() ? `?${search.toString()}` : "";
  return safeFetch(apiUrl(`/api/bookkeeping/qbo/vendor-creations${qs}`), {
    method: "GET",
    headers: withBizHeaders(businessId),
  });
}

export async function getCanonicalQboVendors(businessId, params = {}) {
  const search = new URLSearchParams();
  if (params.limit) search.set("limit", String(params.limit));
  const qs = search.toString() ? `?${search.toString()}` : "";
  return safeFetch(apiUrl(`/api/bookkeeping/qbo/canonical-vendors${qs}`), {
    method: "GET",
    headers: withBizHeaders(businessId),
  });
}

export async function useExistingCanonicalQboVendor(businessId, canonicalVendorId, body = {}) {
  return safeFetch(apiUrl(`/api/bookkeeping/qbo/canonical-vendors/${encodeURIComponent(canonicalVendorId)}/use-existing`), {
    method: "POST",
    headers: withBizHeaders(businessId, { "Content-Type": "application/json" }),
    body: JSON.stringify(body || {}),
  });
}

export async function createBizziCanonicalQboVendor(businessId, canonicalVendorId, body = {}) {
  return safeFetch(apiUrl(`/api/bookkeeping/qbo/canonical-vendors/${encodeURIComponent(canonicalVendorId)}/create-bizzi-vendor`), {
    method: "POST",
    headers: withBizHeaders(businessId, { "Content-Type": "application/json" }),
    body: JSON.stringify(body || {}),
  });
}

export default {
  getAccounts,
  getTransactions,
  getQboCoa,
  getCanonicalQboCoa,
  approveExistingCanonicalQboAccount,
  createPreferredCanonicalQboAccount,
  approveTransactions,
  undoTransaction,
  rejectCreditCardPayment,
  markCreditCardPayment,
  confirmCreditCardPaymentMatch,
  discoverCreditCardPaymentMatch,
  confirmSplitTransaction,
  confirmLoanPaymentSplit,
  treatLoanPaymentAsRegularTransaction,
  updateHandledTransaction,
  suggestTransactions,
  getBookkeepingProcessingStatus,
  retryBookkeepingProcessing,
  enrichCounterparties,
  triggerPlaidSync,
  getAccountMappings,
  updateAccountMapping,
  getMappingStatus,
  getReconciliationStatus,
  runReconciliationStatus,
  getReconciledTransactions,
  runReconciliations,
  getReconciliationsStatus,
  getReconciliationsTransactions,
  getReconciliationsMonths,
  getReconciliationsRuns,
  getPlaidStatus,
  createPlaidLinkToken,
  createPlaidUpdateLinkToken,
  completePlaidRepair,
  bootstrapPlaidRecoveryState,
  selectPlaidReplacementRecoveryAccount,
  getPlaidRecoveryStatus,
  preparePlaidRecoveryPreview,
  confirmPlaidReplacementLineage,
  getPlaidRecoveryBatchRows,
  admitPlaidRecoveryBatch,
  releasePlaidRecoveryHold,
  exchangePlaidPublicToken,
  disconnectPlaid,
  getQboCoaCreations,
  createQboCoaAccount,
  getQboPaymentAccounts,
  ensureQboPaymentAccount,
  getQboVendorCreations,
  getCanonicalQboVendors,
  useExistingCanonicalQboVendor,
  createBizziCanonicalQboVendor,
};

export async function getBookkeepingRunProgress(businessId, accountId, { runId, signal } = {}) {
  const query = new URLSearchParams({ account_id: accountId });
  if (runId) query.set('run_id', runId);
  return safeFetch(apiUrl(`/api/bookkeeping/processing/progress?${query}`), {
    signal, cache: 'no-store', headers: withBizHeaders(businessId),
  });
}
