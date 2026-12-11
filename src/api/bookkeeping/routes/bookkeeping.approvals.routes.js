import { qboEnvName } from "../../../utils/qboEnv.js";
import { resetReopenedSplitDecision } from "../../../services/bookkeeping/resetReopenedSplitDecision.js";
import { Router } from "express";
import crypto from "crypto";
import process from "node:process";
import { supabase } from "../../../services/supabaseAdmin.js";
import { requireAuth } from "../../gpt/middlewares/requireAuth.js";
import { ensureBusinessId } from "./_bookkeepingRouteUtils.js";
import {
  confirmCreditCardPaymentMatchForTransaction,
  discoverCreditCardPaymentMatchForTransaction,
  markTransactionAsCreditCardPayment,
  rejectCreditCardPaymentSuggestion,
  undoCreditCardPaymentPairForTransaction,
} from "../../../services/bookkeeping/creditCardPaymentPairService.js";
import {
  confirmLoanPaymentSplit,
  recordLoanPaymentRegularOverride,
  LoanPaymentWorkflowError,
} from "../../../services/bookkeeping/loanPaymentWorkflow.js";
import {
  confirmSplitTransaction,
  SplitTransactionWorkflowError,
} from "../../../services/bookkeeping/splitTransactionWorkflow.js";
import { fetchChartOfAccounts } from "../../../services/bookkeeping/qboAccounts.js";
import {
  approveBookkeepingTransactions,
  BookkeepingApprovalError,
  resolveBookkeepingPostAfter,
} from "../../../services/bookkeeping/bookkeepingApprovalService.js";
import { refreshOperatorRequestSummaryBestEffort } from "../../../services/bookkeeping/operatorRequestSummaryService.js";
import { persistCreditCardInflowResolution, persistTransactionResolution } from "../../../services/bookkeeping/transactionResolutionService.js";
import { recoverHandledPostingDispositions } from "../../../services/bookkeeping/handledPostingDispositionRecoveryService.js";
import {
  detectQuickBooksPaymentsProtectedWorkflow,
  hasAuthoritativeQuickBooksMatch,
  quickBooksPaymentsProtectedMeta,
} from "../../../services/bookkeeping/quickBooksPaymentsProtectedWorkflow.js";

const router = Router();
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

router.put("/transactions/:transactionId/resolution", requireAuth, async (req, res) => {
  const businessId = ensureBusinessId(req, res);
  if (!businessId) return;
  try {
    const result = await persistTransactionResolution({
      db: supabase,
      businessId,
      transactionId: req.params.transactionId,
      resolution: req.body?.resolution,
      actor: req.user?.id || req.auth?.userId || null,
      source: req.tenantContext?.mode === "admin_view" ? "admin_customer_app" : "books_review",
    });
    return res.json(result);
  } catch (err) {
    return res.status(err?.status || 500).json({ ok: false, error: err?.code || "transaction_resolution_save_failed", message: err?.status ? err.message : "Could not save this workflow selection." });
  }
});

router.put("/transactions/:transactionId/credit-card-inflow-resolution", requireAuth, async (req, res) => {
  const businessId = ensureBusinessId(req, res);
  if (!businessId) return;
  try {
    const result = await persistCreditCardInflowResolution({
      db: supabase,
      businessId,
      transactionId: req.params.transactionId,
      resolution: req.body?.resolution,
      selectedQboAccountId: req.body?.selected_qbo_account_id,
      selectedQboAccountName: req.body?.selected_qbo_account_name,
      linkedOriginalTransactionId: req.body?.linked_original_transaction_id,
      standaloneRefundAcknowledged: req.body?.standalone_refund_acknowledged === true,
      matchedAccountId: req.body?.matched_account_id,
      matchedQboTransactionId: req.body?.matched_qbo_transaction_id,
      actor: req.user?.id || req.auth?.userId || null,
      source: req.tenantContext?.mode === "admin_view" ? "admin_customer_app" : "manual_post_credit_type",
      requestId: req.get("x-idempotency-key") || req.get("x-request-id") || null,
      expectedUpdatedAt: req.body?.expected_updated_at || null,
    });
    let eligibility = null;
    let recheckError = null;
    try {
      eligibility = await recoverHandledPostingDispositions({
        db: supabase,
        businessId,
        transactionIds: [req.params.transactionId],
        limit: 1,
        graceHours: Number(process.env.BOOKS_POST_GRACE_HOURS || 24),
      });
    } catch (error) {
      recheckError = error?.code || "posting_eligibility_recheck_failed";
    }
    const scheduled = Number(eligibility?.scheduled || 0) > 0;
    const remainingBlocker = Object.entries(eligibility?.reasons || {}).find(([, count]) => Number(count) > 0)?.[0] || recheckError;
    return res.json({
      ...result,
      ok: true,
      action_code: "save_protected_inflow_resolution",
      resolution_status: "saved",
      eligibility_status: recheckError ? "recheck_failed" : scheduled ? "eligible" : "checked",
      schedule_status: scheduled ? "scheduled" : "not_scheduled",
      post_after: eligibility?.post_after || null,
      posting_intent_status: scheduled ? "created_or_reused" : "not_created",
      remaining_blocker: scheduled ? null : remainingBlocker,
      next_action: scheduled ? "post_now" : "recheck_schedule",
      request_id: result?.credit_card_inflow_resolution?.request_id || null,
      provider_calls_made: 0,
      partial_success: Boolean(recheckError),
      message: recheckError ? "Type saved; scheduling needs another check" : scheduled ? "Type saved and posting eligibility scheduled." : "Type saved; eligibility was rechecked.",
      eligibility_recheck: eligibility,
    });
  } catch (err) {
    return res.status(err?.status || 500).json({ ok: false, error: err?.code || "credit_card_inflow_resolution_save_failed", message: err?.status ? err.message : "Could not save this credit type." });
  }
});

router.post("/approve", requireAuth, async (req, res) => {
  const raw = req.body || {};
  const businessId = ensureBusinessId(req, res);
  if (!businessId) return;
  const actorId = req.auth?.userId || req.user?.id || null;
  if (!actorId || !UUID_RE.test(String(actorId))) {
    return res.status(401).json({
      ok: false,
      error: "approval_actor_invalid",
      message: "Approval could not be authenticated. Please sign in again.",
    });
  }

  const items = raw.items || raw.transactions || raw.approvals || [];
  try {
    const result = await approveBookkeepingTransactions({
      businessId,
      items,
      actorId,
      actorType: req.tenantContext?.mode === "admin_view" ? "admin" : "user",
      source: req.tenantContext?.mode === "admin_view" ? "admin_customer_app" : "books_review",
      requireNeedsReview: true,
      deferFollowUps: true,
      db: supabase,
    });
    return res.json({ ok: true, updated: result.updated, rows: result.rows, warnings: result.warnings, vendor_rule_results: result.vendor_rule_results || [] });
  } catch (err) {
    if (err instanceof BookkeepingApprovalError) {
      return res.status(err.status || 400).json({ ok: false, error: err.error, ...err.details });
    }
    console.error("[bookkeeping][approve] failed", {
      business_id: businessId,
      transaction_ids: items.map((item) => item?.txnId || item?.transaction_id || item?.id).filter(Boolean),
      actor_id: actorId,
      actor_type: req.tenantContext?.mode === "admin_view" ? "admin" : "user",
      endpoint: "/api/bookkeeping/approve",
      request_id: req.headers["x-request-id"] || req.headers["x-correlation-id"] || null,
      deploy_sha: process.env.RAILWAY_GIT_COMMIT_SHA || process.env.GIT_SHA || null,
      database_error_code: err?.code || null,
      rollback_status: "no_approval_commit",
      error: err?.message || String(err),
    });
    return res.status(500).json({
      ok: false,
      error: "approve_failed",
      message: "Approval could not be completed. The transaction remains in Needs Review. Please try again.",
    });
  }
});

router.post("/undo", requireAuth, async (req, res) => {
  const raw = req.body || {};
  const businessId = ensureBusinessId(req, res);
  const txnId = raw.txnId || raw.transaction_id || raw.transactionId || raw.id || null;

  if (!businessId) return;
  if (!txnId) {
    return res.status(400).json({ ok: false, error: "missing_transaction_id" });
  }

  try {
    const existingPairResult = await undoCreditCardPaymentPairForTransaction({
      db: supabase,
      businessId,
      transactionId: txnId,
    }).catch((err) => {
      if (err?.message === "cc_payment_pair_not_found") return null;
      throw err;
    });
    if (existingPairResult?.undone) {
      await refreshOperatorRequestSummaryBestEffort({
        businessId,
        reason: "cc_payment_pair_undo",
      });
      return res.json(existingPairResult);
    }

    const nowIso = new Date().toISOString();
    const { data: existingCategorization, error: existingCategorizationErr } = await supabase
      .from("transaction_categorizations")
      .select("status,meta,qbo_txn_id,posted_at,reconciled_at")
      .eq("business_id", businessId)
      .eq("transaction_id", txnId)
      .maybeSingle();
    if (existingCategorizationErr) throw existingCategorizationErr;
    if (hasAuthoritativeQuickBooksMatch(existingCategorization || {})) {
      return res.status(409).json({ ok: false, error: "confirmed_match_requires_match_undo", message: "Use the match-specific Undo action to change a confirmed QuickBooks match." });
    }
    if (existingCategorization?.qbo_txn_id || existingCategorization?.posted_at || existingCategorization?.status === "posted") {
      return res.status(409).json({ ok: false, error: "transaction_already_posted", message: "This transaction has already posted to QuickBooks." });
    }
    const { data: bankTransaction, error: bankTransactionErr } = await supabase
      .from("bank_transactions")
      .select("id,name,merchant_name,counterparty_name,amount,direction,raw")
      .eq("business_id", businessId)
      .eq("id", txnId)
      .maybeSingle();
    if (bankTransactionErr) throw bankTransactionErr;
    if (existingCategorization?.meta?.taxonomy_type === "split_transaction" ||
        existingCategorization?.meta?.split_transaction_id ||
        (existingCategorization?.status === "needs_review" && existingCategorization?.meta?.split_undo_audit)) {
      const { data, error } = await supabase.rpc("undo_split_categorization", {
        p_business_id: businessId,
        p_transaction_id: txnId,
        p_actor_id: req.user?.id || req.auth?.userId,
      });
      if (error) throw error;
      await refreshOperatorRequestSummaryBestEffort({ businessId, reason: "approval_undo" });
      return res.json(data);
    }
    const quickBooksPayments = detectQuickBooksPaymentsProtectedWorkflow(bankTransaction || {});
    const undoMeta = quickBooksPaymentsProtectedMeta({
      ...(existingCategorization?.meta || {}),
      review_reopen_authorized: true,
      review_reopen_reason: "approval_undone_by_user",
      posting_in_progress: false,
      next_post_attempt_at: null,
      posting_cancelled_at: nowIso,
      posting_generation: crypto.randomUUID(),
    }, quickBooksPayments);
    delete undoMeta.user_selected_resolution;
    delete undoMeta.resolution_selected_at;
    delete undoMeta.resolution_selected_by;
    delete undoMeta.resolution_selection_source;
    const { data: updatedRows, error: updateErr } = await supabase
      .from("transaction_categorizations")
      .update({
        status: "needs_review",
        final_qbo_account_id: null,
        final_qbo_account_name: null,
        decided_by: "user",
        decided_at: nowIso,
        updated_at: nowIso,
        post_after: null,
        post_error: null,
        meta: undoMeta,
        // QBO posting evidence is intentionally preserved. Undo does not void,
        // delete, reverse, or make a posted transaction eligible to post again.
      })
      .eq("business_id", businessId)
      .eq("transaction_id", txnId)
      .select("business_id,transaction_id,status,final_qbo_account_id,final_qbo_account_name,qbo_txn_id,qbo_txn_type,posted_at");

    if (updateErr) throw updateErr;

    let rows = updatedRows || [];
    let updated_count = rows.length;

    if (!updated_count) {
      const { data: inserted, error: insertErr } = await supabase
        .from("transaction_categorizations")
        .upsert(
          {
            business_id: businessId,
            transaction_id: txnId,
            status: "needs_review",
            final_qbo_account_id: null,
            final_qbo_account_name: null,
            decided_by: "user",
            decided_at: nowIso,
            updated_at: nowIso,
            post_after: null,
            post_error: null,
            meta: undoMeta,
          },
          { onConflict: "business_id,transaction_id" }
        )
        .select("business_id,transaction_id,status,final_qbo_account_id,final_qbo_account_name,qbo_txn_id,qbo_txn_type,posted_at");
      if (insertErr) throw insertErr;
      rows = inserted || [];
      updated_count = rows.length;
    }

    await refreshOperatorRequestSummaryBestEffort({
      businessId,
      reason: "approval_undo",
    });

    console.info("[bookkeeping][undo]", { businessId, txnId, updated_count });
    return res.json({ ok: true, reverted: true, txn_id: txnId, updated_count, rows });
  } catch (err) {
    const code = String(err?.message || "");
    if (code.startsWith("cc_payment_") || code === "missing_cc_payment_pair_undo_identity") {
      return res.status(err?.status || 400).json({ ok: false, error: code, message: code });
    }
    console.error("[bookkeeping][undo] failed", err?.message || err);
    return res.status(500).json({
      ok: false,
      error: "undo_failed",
      message: err?.message || "failed",
    });
  }
});

router.post("/credit-card-payments/reject", requireAuth, async (req, res) => {
  const raw = req.body || {};
  const businessId = ensureBusinessId(req, res);
  const txnId = raw.txnId || raw.transaction_id || raw.transactionId || raw.id || null;
  if (!businessId) return;
  if (!txnId) return res.status(400).json({ ok: false, error: "missing_transaction_id" });

  try {
    const result = await rejectCreditCardPaymentSuggestion({
      businessId,
      transactionId: txnId,
    });
    await refreshOperatorRequestSummaryBestEffort({
      businessId,
      reason: "cc_payment_rejection",
    });
    return res.json(result);
  } catch (err) {
    const code = String(err?.message || "cc_payment_reject_failed");
    if (code.startsWith("cc_payment_") || code === "missing_cc_payment_rejection_identity") {
      return res.status(400).json({ ok: false, error: code });
    }
    console.error("[bookkeeping][cc-payment-reject] failed", err?.message || err);
    return res.status(500).json({
      ok: false,
      error: "cc_payment_reject_failed",
      message: err?.message || "failed",
    });
  }
});

router.post("/credit-card-payments/mark", requireAuth, async (req, res) => {
  const raw = req.body || {};
  const businessId = ensureBusinessId(req, res);
  const txnId = raw.txnId || raw.transaction_id || raw.transactionId || raw.id || null;
  if (!businessId) return;
  if (!txnId) return res.status(400).json({ ok: false, error: "missing_transaction_id" });
  if (raw.resolution !== "match_credit_card_payment") return res.status(400).json({ ok: false, error: "resolution_payload_mismatch" });

  try {
    const result = await markTransactionAsCreditCardPayment({
      businessId,
      transactionId: txnId,
    });
    await refreshOperatorRequestSummaryBestEffort({
      businessId,
      reason: "cc_payment_marked",
    });
    return res.json(result);
  } catch (err) {
    const code = String(err?.message || "cc_payment_mark_failed");
    if (code.startsWith("cc_payment_") || code === "missing_cc_payment_mark_identity" || code === "pending_transaction_not_matchable") {
      return res.status(err?.status || 400).json({ ok: false, error: code, message: code });
    }
    console.error("[bookkeeping][cc-payment-mark] failed", err?.message || err);
    return res.status(500).json({
      ok: false,
      error: "cc_payment_mark_failed",
      message: err?.message || "failed",
    });
  }
});

router.post("/credit-card-payments/:transactionId/discover-match", requireAuth, async (req, res) => {
  const businessId = ensureBusinessId(req, res);
  const transactionId = req.params?.transactionId;
  const targetQboAccountId = req.body?.target_qbo_account_id || req.body?.targetQboAccountId || null;
  if (!businessId) return;
  if (!transactionId) return res.status(400).json({ ok: false, error: "missing_transaction_id" });
  if (!targetQboAccountId) return res.status(400).json({ ok: false, error: "missing_target_qbo_account_id" });

  try {
    const result = await discoverCreditCardPaymentMatchForTransaction({
      businessId,
      transactionId,
      targetQboAccountId,
    });
    return res.json(result);
  } catch (err) {
    const code = String(err?.message || "cc_payment_discover_match_failed");
    if (err?.code === "cc_payment_match_schema_update_required" || code.startsWith("cc_payment_") || code === "missing_cc_payment_match_target" || code === "pending_transaction_not_matchable") {
      return res.status(err?.status || 400).json({ ok: false, error: code, message: code });
    }
    console.error("[bookkeeping][cc-payment-discover-match] failed", err?.message || err);
    return res.status(500).json({
      ok: false,
      error: "cc_payment_discover_match_failed",
      message: err?.message || "failed",
    });
  }
});

router.post("/credit-card-payments/:transactionId/confirm-match", requireAuth, async (req, res) => {
  const routeStartedAt = Date.now();
  const correlationId = String(req.get?.("x-correlation-id") || req.get?.("x-request-id") || crypto.randomUUID());
  const businessId = ensureBusinessId(req, res);
  const authAndBusinessResolutionMs = Date.now() - routeStartedAt;
  res.once("finish", () => {
    console.info("[bookkeeping][cc-payment-confirm-match] response-finished", {
      correlation_id: correlationId,
      server_response_serialization_and_flush_ms: Math.max(0, Date.now() - Number(res.locals?.ccMatchSerializationStartedAt || Date.now())),
      total_server_request_ms: Date.now() - routeStartedAt,
    });
  });
  const transactionId = req.params?.transactionId;
  const targetQboAccountId = req.body?.target_qbo_account_id || req.body?.targetQboAccountId || null;
  const targetTransactionId = req.body?.target_transaction_id || req.body?.targetTransactionId || null;
  const expectedCandidateVersion = req.body?.expected_candidate_version || req.body?.expectedCandidateVersion || null;
  const idempotencyKey = req.body?.idempotency_key || req.get?.("Idempotency-Key") || null;
  if (!businessId) return;
  if (!transactionId) return res.status(400).json({ ok: false, error: "missing_transaction_id" });
  if (!targetQboAccountId) return res.status(400).json({ ok: false, error: "missing_target_qbo_account_id" });

  try {
    const result = await confirmCreditCardPaymentMatchForTransaction({
      businessId,
      transactionId,
      targetQboAccountId,
      targetTransactionId,
      expectedCandidateVersion,
      idempotencyKey,
      correlationId,
      actor: req.user?.id || "user",
      matchMethod: "customer_books_review",
    });
    result.timings_ms = {
      ...(result.timings_ms || {}),
      authentication_and_business_resolution_ms: authAndBusinessResolutionMs,
      response_preparation_ms: Math.max(0, Date.now() - routeStartedAt - Number(result.timings_ms?.database_rpc_round_trip_and_commit_ms || 0)),
      total_route_pre_serialization_ms: Date.now() - routeStartedAt,
    };
    if (result?.matched !== true) {
      const status = result?.code === "cc_payment_pair_ambiguous" ? 409 : 200;
      return res.status(status).json({
        ok: false,
        matched: false,
        error: result?.code || "cc_payment_no_matching_counterpart",
        message: result?.message || "No matching opposite-side payment was found yet.",
        candidates: result?.candidates || [],
      });
    }
    void refreshOperatorRequestSummaryBestEffort({
      businessId,
      reason: "cc_payment_match_confirmed",
    });
    res.set("x-correlation-id", correlationId);
    console.info("[bookkeeping][cc-payment-confirm-match] completed", {
      correlation_id: correlationId,
      transaction_ids: [transactionId, targetTransactionId].filter(Boolean),
      timings_ms: result.timings_ms,
    });
    res.locals.ccMatchSerializationStartedAt = Date.now();
    return res.json(result);
  } catch (err) {
    const code = String(err?.message || "cc_payment_confirm_match_failed");
    console.error("[bookkeeping][cc-payment-confirm-match] failed", {
      correlation_id: correlationId,
      business_id: businessId,
      transaction_ids: err?.transactionIds || [transactionId, targetTransactionId].filter(Boolean),
      attempted_transition: err?.attemptedTransition || null,
      postgres_code: err?.pgCode || null,
      constraint: err?.constraint || null,
      error_code: err?.code || null,
    });
    if (err?.code === "cc_payment_match_schema_update_required" || code.startsWith("cc_payment_") || code === "missing_cc_payment_match_target" || code === "pending_transaction_not_matchable") {
      return res.status(err?.status || 400).json({
        ok: false,
        error: err?.code || code,
        message: err?.code === "cc_payment_match_schema_update_required" ? err.message : code,
        correlation_id: correlationId,
      });
    }
    return res.status(500).json({
      ok: false,
      error: "cc_payment_confirm_match_failed",
      message: "This credit-card payment match could not be saved. Please try again.",
      correlation_id: correlationId,
    });
  }
});

router.post("/loan-payments/:transactionId/confirm-split", requireAuth, async (req, res) => {
  const businessId = ensureBusinessId(req, res);
  const transactionId = req.params?.transactionId;
  const split = req.body?.split || req.body || {};
  if (!businessId) return;
  if (!transactionId) return res.status(400).json({ ok: false, error: "missing_transaction_id" });

  try {
    const { data: transaction, error: txnErr } = await supabase
      .from("bank_transactions")
      .select("id,business_id,date,name,merchant_name,counterparty_name,transaction_type,merchant_entity_id,amount,direction,pending,plaid_account_id,iso_currency_code,unofficial_currency_code")
      .eq("business_id", businessId)
      .eq("is_archived", false)
      .eq("id", transactionId)
      .maybeSingle();
    if (txnErr) throw txnErr;
    if (!transaction) return res.status(404).json({ ok: false, error: "transaction_not_found" });
    const { data: existingCat, error: catFetchErr } = await supabase
      .from("transaction_categorizations")
      .select("status,posted_at,qbo_txn_id,meta")
      .eq("business_id", businessId)
      .eq("transaction_id", transactionId)
      .maybeSingle();
    if (catFetchErr) throw catFetchErr;
    if (existingCat?.status === "posted" || existingCat?.posted_at || existingCat?.qbo_txn_id) {
      return res.status(409).json({ ok: false, error: "transaction_already_posted" });
    }

    const accounts = await fetchChartOfAccounts(businessId);
    const accountsById = new Map((accounts || []).map((account) => [String(account.id), account]));
    const actorId = req.user?.id || req.auth?.userId || null;
    const result = await confirmLoanPaymentSplit({
      db: supabase,
      businessId,
      transaction,
      split,
      accountsById,
      actorId,
      actorType: req.tenantContext?.mode === "admin_view" ? "admin" : "user",
    });
    const nowIso = new Date().toISOString();
    const nextMeta = {
      ...(existingCat?.meta || {}),
      taxonomy_type: "loan_payment",
      loan_payment_split_status: "confirmed",
      loan_payment_split_id: result?.split?.id || null,
      loan_lender_profile_id: result?.lenderProfile?.id || null,
      protected_workflow: "loan_payment",
      safe_to_auto_post: false,
    };
    const { data: categorization, error: upsertErr } = await supabase
      .from("transaction_categorizations")
      .upsert(
        {
          business_id: businessId,
          transaction_id: transactionId,
          status: "needs_review",
          final_qbo_account_id: null,
          final_qbo_account_name: null,
          decided_by: "user",
          decided_at: nowIso,
          updated_at: nowIso,
          post_after: null,
          post_error: null,
          meta: nextMeta,
        },
        { onConflict: "business_id,transaction_id" }
      )
      .select("business_id,transaction_id,status,meta,post_after")
      .maybeSingle();
    if (upsertErr) throw upsertErr;
    await refreshOperatorRequestSummaryBestEffort({
      businessId,
      reason: "loan_payment_split_confirmed",
    });
    return res.json({ ok: true, loan_payment: true, lender_profile: result?.lenderProfile || null, split: result?.split || null, categorization });
  } catch (err) {
    const code = String(err?.message || "loan_payment_split_failed");
    if (err instanceof LoanPaymentWorkflowError || code.startsWith("loan_") || code === "pending_transaction_not_postable") {
      return res.status(err?.status || 400).json({ ok: false, error: code, message: code, details: err?.details || null });
    }
    console.error("[bookkeeping][loan-payment-confirm-split] failed", err?.message || err);
    return res.status(500).json({ ok: false, error: "loan_payment_split_failed", message: err?.message || "failed" });
  }
});

router.post("/transactions/:transactionId/confirm-split", requireAuth, async (req, res) => {
  const businessId = ensureBusinessId(req, res);
  const transactionId = req.params?.transactionId;
  const split = req.body?.split || req.body || {};
  if (!businessId) return;
  if (!transactionId) return res.status(400).json({ ok: false, error: "missing_transaction_id" });
  if (req.body?.resolution !== "split_transaction") return res.status(400).json({ ok: false, error: "resolution_payload_mismatch" });

  const correlationId = req.get("x-correlation-id") || crypto.randomUUID();
  res.set("x-correlation-id", correlationId);
  let writesOccurred = false;
  try {
    const { data: transaction, error: txnErr } = await supabase
      .from("bank_transactions")
      .select("id,business_id,date,name,merchant_name,counterparty_name,transaction_type,merchant_entity_id,amount,direction,pending,plaid_account_id,iso_currency_code,unofficial_currency_code")
      .eq("business_id", businessId)
      .eq("is_archived", false)
      .eq("id", transactionId)
      .maybeSingle();
    if (txnErr) throw txnErr;
    if (!transaction) return res.status(404).json({ ok: false, error: "transaction_not_found" });
    const { data: existingCat, error: catFetchErr } = await supabase
      .from("transaction_categorizations")
      .select("status,posted_at,qbo_txn_id,meta")
      .eq("business_id", businessId)
      .eq("transaction_id", transactionId)
      .maybeSingle();
    if (catFetchErr) throw catFetchErr;
    if (existingCat?.status === "posted" || existingCat?.posted_at || existingCat?.qbo_txn_id) {
      return res.status(409).json({ ok: false, error: "transaction_already_posted" });
    }

    const accounts = await fetchChartOfAccounts(businessId);
    const accountsById = new Map((accounts || []).map((account) => [String(account.id), account]));
    const actorId = req.user?.id || req.auth?.userId || null;
    await resetReopenedSplitDecision({ db: supabase, businessId, transactionId, actorId, current: existingCat });
    const result = await confirmSplitTransaction({
      db: supabase,
      businessId,
      transaction,
      split: { ...split, split_type: "general" },
      accountsById,
      actorId,
      actorType: req.tenantContext?.mode === "admin_view" ? "admin" : "user",
    });
    writesOccurred = result?.created === true;
    const nowIso = new Date().toISOString();
    const { postAfter } = await resolveBookkeepingPostAfter({
      db: supabase,
      businessId,
      graceHours: 24,
      nowMs: Date.parse(nowIso),
    });
    const nextMeta = {
      ...(existingCat?.meta || {}),
      taxonomy_type: "split_transaction",
      posting_shape_env: qboEnvName,
      split_transaction_status: "confirmed",
      split_transaction_id: result?.split?.id || null,
      protected_workflow: "split_transaction",
      safe_to_auto_post: true,
      auto_approve_reason: "manual_user",
      posting_generation: crypto.randomUUID(),
      posting_in_progress: false,
    };
    delete nextMeta.posting_cancelled_at;
    delete nextMeta.posting_shape_binding;
    delete nextMeta.posting_shape_expected;
    const { data: categorization, error: upsertErr } = await supabase
      .from("transaction_categorizations")
      .upsert(
        {
          business_id: businessId,
          transaction_id: transactionId,
          status: "approved",
          final_qbo_account_id: null,
          final_qbo_account_name: null,
          decided_by: "user",
          decided_at: nowIso,
          updated_at: nowIso,
          post_after: postAfter,
          post_error: null,
          meta: nextMeta,
        },
        { onConflict: "business_id,transaction_id" }
      )
      .select("business_id,transaction_id,status,meta,post_after")
      .maybeSingle();
    if (upsertErr) {
      if (result?.created && result?.split?.id) {
        await supabase.from("transaction_splits").delete().eq("business_id", businessId).eq("id", result.split.id);
      }
      throw upsertErr;
    }
    await refreshOperatorRequestSummaryBestEffort({
      businessId,
      reason: "split_transaction_confirmed",
    });
    return res.json({ ok: true, split_transaction: true, split: result?.split || null, categorization, correlation_id: correlationId });
  } catch (err) {
    const code = String(err?.message || "split_transaction_failed");
    if (err?.code === "split_undo_requires_posting_reconciliation") {
      return res.status(409).json({ ok: false, error: err.code, message: err.message });
    }
    if (err instanceof SplitTransactionWorkflowError || code.startsWith("split_transaction_") || code === "pending_transaction_not_postable") {
      return res.status(err?.status || 400).json({ ok: false, error: code, message: code, details: err?.details || null });
    }
    console.error("[bookkeeping][confirm-split-transaction] failed", {
      business_id: businessId,
      transaction_id: transactionId,
      endpoint: "POST /api/bookkeeping/transactions/:transactionId/confirm-split",
      deployment_version: process.env.RAILWAY_GIT_COMMIT_SHA || process.env.DEPLOYMENT_VERSION || null,
      correlation_id: correlationId,
      database_error_code: err?.code || null,
      writes_occurred: writesOccurred,
      error: err?.message || String(err),
    });
    return res.status(500).json({ ok: false, error: "split_transaction_failed", message: "Could not save this split. Your transaction was not changed. Please try again.", correlation_id: correlationId });
  }
});

router.post("/loan-payments/:transactionId/treat-as-regular", requireAuth, async (req, res) => {
  const businessId = ensureBusinessId(req, res);
  const transactionId = req.params?.transactionId;
  if (!businessId) return;
  if (!transactionId) return res.status(400).json({ ok: false, error: "missing_transaction_id" });

  try {
    const actorId = req.user?.id || req.auth?.userId || null;
    await recordLoanPaymentRegularOverride({
      db: supabase,
      businessId,
      transactionId,
      actorId,
      actorType: "user",
    });
    const { data: existingCat, error: catFetchErr } = await supabase
      .from("transaction_categorizations")
      .select("meta")
      .eq("business_id", businessId)
      .eq("transaction_id", transactionId)
      .maybeSingle();
    if (catFetchErr) throw catFetchErr;
    const nextMeta = {
      ...(existingCat?.meta || {}),
      taxonomy_override: "not_loan_payment",
      loan_payment_rejected: true,
      safe_to_auto_post: false,
    };
    delete nextMeta.loan_payment_split_status;
    const nowIso = new Date().toISOString();
    const { data, error } = await supabase
      .from("transaction_categorizations")
      .upsert(
        {
          business_id: businessId,
          transaction_id: transactionId,
          status: "needs_review",
          decided_by: "user",
          decided_at: nowIso,
          updated_at: nowIso,
          post_after: null,
          post_error: null,
          meta: nextMeta,
        },
        { onConflict: "business_id,transaction_id" }
      )
      .select("business_id,transaction_id,status,meta")
      .maybeSingle();
    if (error) throw error;
    await refreshOperatorRequestSummaryBestEffort({
      businessId,
      reason: "loan_payment_regular_override",
    });
    return res.json({ ok: true, regular_transaction: true, categorization: data });
  } catch (err) {
    console.error("[bookkeeping][loan-payment-regular-override] failed", err?.message || err);
    return res.status(500).json({ ok: false, error: "loan_payment_regular_override_failed", message: err?.message || "failed" });
  }
});

export default router;
