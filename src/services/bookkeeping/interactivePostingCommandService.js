import { hasCurrentDuplicateReview } from "./duplicateReviewEvidence.js";
import { statementPendingWorkflowRow } from "./statementPendingAuthority.js";
/* global process */
import crypto from "crypto";
import {
  runMerchantBacklogApprovalOperation,
  markMerchantBacklogApprovalOperationFailed,
  persistMerchantApprovalVendorRule,
} from "./autoPostControl.js";
import { deriveBookkeepingPostingAction } from "./bookkeepingPostingActionEligibility.js";
import { hasActualProviderWriteBoundary } from "./providerBoundaryEvidence.js";
import { canonicalPostingEligibility } from "./canonicalPostingEligibility.js";
import { qboEnvName } from "../../utils/qboEnv.js";

export const INTERACTIVE_POSTING_COMMAND_TYPE = "interactive_transaction_post";
export const INTERACTIVE_COMMAND_STATES = Object.freeze({
  ACCEPTED: "accepted",
  CLAIMED: "claimed",
  PROCESSING: "processing",
  POSTING: "posting",
  POSTED: "posted",
  RETRYABLE_FAILURE: "retryable_failure",
  BLOCKED: "blocked",
  FAILED: "failed",
});

const TERMINAL_STATES = new Set([
  INTERACTIVE_COMMAND_STATES.POSTED,
  INTERACTIVE_COMMAND_STATES.BLOCKED,
  INTERACTIVE_COMMAND_STATES.FAILED,
]);

const ACTIVE_STATES = new Set([
  INTERACTIVE_COMMAND_STATES.ACCEPTED,
  INTERACTIVE_COMMAND_STATES.CLAIMED,
  INTERACTIVE_COMMAND_STATES.PROCESSING,
  INTERACTIVE_COMMAND_STATES.POSTING,
  INTERACTIVE_COMMAND_STATES.RETRYABLE_FAILURE,
]);

let defaultSupabasePromise = null;
let duplicatePreflightFactoryPromise = null;

async function getDefaultSupabase() {
  defaultSupabasePromise ||= import("../supabaseAdmin.js").then((module) => module.supabase);
  return defaultSupabasePromise;
}

async function getDefaultDuplicatePreflight() {
  duplicatePreflightFactoryPromise ||= import("./qboDuplicatePreflightService.js").then((module) => module.createCachedLiveDuplicatePreflight);
  const createCachedLiveDuplicatePreflight = await duplicatePreflightFactoryPromise;
  return createCachedLiveDuplicatePreflight();
}

function serviceIdentity() {
  return `${process.env.RAILWAY_SERVICE_NAME || process.env.HOSTNAME || "interactive-posting"}:${process.pid || "worker"}`;
}

function deploymentSha() {
  return process.env.RAILWAY_GIT_COMMIT_SHA || process.env.GIT_SHA || null;
}

function nowIso(now = new Date()) {
  return now instanceof Date ? now.toISOString() : new Date(now).toISOString();
}

function stableOperationHash(input = {}) {
  return crypto.createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

function uniqueSortedIds(ids = []) {
  return Array.from(new Set((ids || []).filter(Boolean).map(String))).sort();
}

function sanitizeMessage(value = "") {
  return String(value || "Posting could not finish.").replace(/\s+/g, " ").slice(0, 500);
}

function postingFailureResult({ transactionId, error, childOperationId = null, providerWriteStarted = false } = {}) {
  const internalCode = String(error?.code || error?.message || "interactive_posting_failed");
  const normalized = internalCode.toLowerCase();
  let safeReasonCode = "qbo_posting_failed";
  let safeMessage = "QuickBooks could not complete this posting. Nothing was posted. Try again.";
  let action = "retry";
  let retryable = true;
  let ambiguous = false;

  if (!providerWriteStarted && /posting_action_not_permitted|manual_post_not_completed|child_result_missing|posting_lock|prepare|compile|validation/.test(normalized)) {
    safeReasonCode = "pre_provider_posting_failure";
    safeMessage = "Bizzi could not prepare this posting. QuickBooks was not changed.";
    action = "retry";
    retryable = true;
  } else if (/possible.*duplicate|duplicate_preflight|duplicate_candidate_changed|existing_qbo|match.*review/.test(normalized)) {
    safeReasonCode = "possible_existing_qbo_transaction";
    safeMessage = normalized === "duplicate_candidate_changed_review_again"
      ? "Review saved, but posting found a new or changed QuickBooks candidate. Review the updated candidate before posting; QuickBooks was not changed."
      : "A possible existing QuickBooks transaction must be reviewed first.";
    action = "review_match";
    retryable = false;
  } else if (/account|mapping|unsupported.*transaction|vendor/.test(normalized)) {
    safeReasonCode = "qbo_account_or_transaction_invalid";
    safeMessage = "The selected QuickBooks account cannot be used for this transaction. Choose a compatible account and try again.";
    action = "choose_account";
    retryable = false;
  } else if (providerWriteStarted && /timeout|unknown|ambiguous|no_receipt|missing_transaction_id|econnreset|socket/.test(normalized)) {
    safeReasonCode = "qbo_result_unconfirmed";
    safeMessage = "Bizzi could not confirm whether QuickBooks accepted this transaction. Posting is paused to prevent a duplicate.";
    action = "check_status";
    retryable = false;
    ambiguous = true;
  } else if (/safety|protected|blocked|not_handled|row_changed/.test(normalized)) {
    safeReasonCode = "posting_safety_blocked";
    safeMessage = "This transaction did not pass the posting safety check. Review its details before trying again.";
    action = "review_transaction";
    retryable = false;
  }

  return {
    transaction_id: transactionId || null,
    parent_operation_id: null,
    child_operation_id: childOperationId,
    state: ambiguous ? "ambiguous" : retryable ? "retryable_failure" : "blocked",
    posted: false,
    retryable,
    ambiguous,
    safe_reason_code: safeReasonCode,
    safe_message: safeMessage,
    action,
    internal_reason_code: internalCode,
    qbo_txn_id: null,
  };
}

function tableStore(db, table) {
  if (!db?.store) return null;
  db.store[table] ||= [];
  return db.store[table];
}

export function buildInteractivePostingOperationId({
  businessId,
  transactionIds = [],
  selectedQboAccountId,
  idempotencyKey = null,
} = {}) {
  const ids = uniqueSortedIds(transactionIds);
  return stableOperationHash({
    type: INTERACTIVE_POSTING_COMMAND_TYPE,
    business_id: businessId || null,
    transaction_ids: ids,
    selected_qbo_account_id: selectedQboAccountId ? String(selectedQboAccountId) : null,
    idempotency_key: idempotencyKey || ids.join(","),
  });
}

function timelineEvent({ command, event, at = new Date(), extra = {} }) {
  const acceptedAt = Date.parse(command?.requested_at || command?.created_at || "");
  const eventAt = nowIso(at);
  return {
    event,
    operation_id: command?.operation_id || null,
    business_id: command?.business_id || null,
    transaction_ids: Array.isArray(command?.transaction_ids) ? command.transaction_ids : [],
    timestamp: eventAt,
    elapsed_ms: Number.isFinite(acceptedAt) ? Math.max(0, Date.parse(eventAt) - acceptedAt) : null,
    service: serviceIdentity(),
    deployment_sha: deploymentSha(),
    lease_attempt: command?.attempt_count ?? null,
    ...extra,
  };
}

export async function appendInteractivePostingCommandEvent({
  db = null,
  operationId,
  event,
  extra = {},
  at = new Date(),
} = {}) {
  db ||= await getDefaultSupabase();
  if (!db || !operationId || !event) return null;
  const current = await fetchInteractivePostingCommand({ db, operationId, maybe: true });
  if (!current) return null;
  const nextEvent = timelineEvent({ command: current, event, at, extra });
  const nextTimeline = [...(Array.isArray(current.event_timeline) ? current.event_timeline : []), nextEvent];
  await updateInteractiveCommand({
    db,
    operationId,
    patch: { event_timeline: nextTimeline },
  });
  console.info("[interactive-posting-command]", nextEvent);
  return nextEvent;
}

async function fetchQboAccount(db, businessId, selectedQboAccountId) {
  if (!selectedQboAccountId) return null;
  if (db.store?.qbo_accounts_cache) {
    return db.store.qbo_accounts_cache.find(
      (row) => row.business_id === businessId && String(row.qbo_account_id) === String(selectedQboAccountId)
    ) || null;
  }
  const { data, error } = await db
    .from("qbo_accounts_cache")
    .select("qbo_account_id,name,account_type,active")
    .eq("business_id", businessId)
    .eq("qbo_account_id", String(selectedQboAccountId))
    .maybeSingle();
  if (error) throw error;
  return data || null;
}

function isDirectTransactionPostCommand(command = {}) {
  return command.command_type === INTERACTIVE_POSTING_COMMAND_TYPE &&
    command.remember_for_future === false &&
    Boolean(command.merchant_snapshot?.requested_action);
}

async function validateDirectTransactionPost({ db, command, transactionIds = [] } = {}) {
  const rows = [];
  for (const transactionId of transactionIds) {
    let categorization;
    let bankTransaction;
    if (db.store) {
      categorization = (db.store.transaction_categorizations || []).find(
        (row) => row.business_id === command.business_id && String(row.transaction_id) === String(transactionId)
      ) || null;
      bankTransaction = (db.store.bank_transactions || []).find(
        (row) => row.business_id === command.business_id && String(row.id) === String(transactionId)
      ) || null;
    } else {
      const [categorizationResult, bankResult] = await Promise.all([
        db.from("transaction_categorizations")
          .select("transaction_id,business_id,status,review_status,posting_status,final_qbo_account_id,qbo_txn_id,post_after,post_error,meta,updated_at")
          .eq("business_id", command.business_id)
          .eq("transaction_id", transactionId)
          .maybeSingle(),
        db.from("bank_transactions")
          .select("id,business_id,pending,pending_resolution_state,pending_resolution_payload,direction,signed_amount,amount")
          .eq("business_id", command.business_id)
          .eq("id", transactionId)
          .maybeSingle(),
      ]);
      if (categorizationResult.error) throw categorizationResult.error;
      if (bankResult.error) throw bankResult.error;
      categorization = categorizationResult.data || null;
      bankTransaction = bankResult.data || null;
    }
    if (!categorization || !bankTransaction) {
      const error = new Error("transaction_not_found");
      error.code = "transaction_not_found";
      throw error;
    }
    if (statementPendingWorkflowRow(bankTransaction).pending === true || bankTransaction.is_pending === true) {
      const error = new Error("pending_transaction_not_postable");
      error.code = "pending_transaction_not_postable";
      throw error;
    }
    if (categorization.qbo_txn_id || String(categorization.status || "").toLowerCase() === "posted") {
      const error = new Error("transaction_already_posted");
      error.code = "transaction_already_posted";
      throw error;
    }
    if (String(categorization.final_qbo_account_id || "") !== String(command.selected_qbo_account_id || "")) {
      const error = new Error("posting_preview_account_changed");
      error.code = "posting_preview_account_changed";
      throw error;
    }
    const expectedVersion = command.expected_row_versions?.[transactionId];
    if (expectedVersion && categorization.updated_at && String(expectedVersion) !== String(categorization.updated_at)) {
      const error = new Error("row_changed");
      error.code = "row_changed";
      throw error;
    }
    const forceSoftDuplicate = command.merchant_snapshot?.force_soft_duplicate_override === true;
    // Revalidate the same accounting shape used when Post Now was accepted.
    // Omitting the bank direction here made resolved credit-card inflows look
    // ineligible even though preview had already compiled them successfully.
    const eligibilityRow = {
      ...categorization,
      direction: bankTransaction.direction || null,
      pending: bankTransaction.pending === true || bankTransaction.is_pending === true,
      signed_amount: bankTransaction.signed_amount ?? bankTransaction.amount ?? null,
    };
    if (command.merchant_snapshot?.accounting_authority === "confirmed_split") {
      const split = await loadSplitCommandAuthority(db, command.business_id, transactionId);
      if (!split || split.binding !== command.merchant_snapshot.posting_shape_binding) {
        throw Object.assign(new Error("posting_shape_changed"), { code: "posting_shape_changed" });
      }
      eligibilityRow.provider_free_preflight = splitCommandPreflight(split);
    }
    const action = deriveBookkeepingPostingAction(eligibilityRow);
    if (!forceSoftDuplicate && (!action.posting_eligible || !["post_now", "retry_posting"].includes(action.permitted_action))) {
      const error = new Error(action.disabled_reason || "posting_action_not_permitted");
      error.code = action.safe_failure_classification || "posting_action_not_permitted";
      throw error;
    }
    rows.push({ transaction_id: transactionId, status: "ready_to_post" });
  }
  return { ok: true, blocked_count: 0, blocked: [], scheduled: rows };
}

function splitCommandPreflight(shape) {
  return { preview_ready: true, split: true, split_line_count: shape.payload.Line.length };
}

async function loadSplitCommandAuthority(db, businessId, transactionId) {
  const {data:row,error}=await db.from("transaction_categorizations").select("meta,final_qbo_account_id")
    .eq("business_id",businessId).eq("transaction_id",transactionId).maybeSingle();
  if (error) throw error;
  if (row?.meta?.taxonomy_type !== "split_transaction" || row.final_qbo_account_id) return null;
  const shape=await canonicalPostingEligibility({db,businessId,transactionId,env:qboEnvName,phase:"worker"});
  if (shape.reason || shape.split !== true || shape.payload?.Line?.length < 2 || !shape.binding || row.meta.posting_shape_binding !== shape.binding) {
    throw Object.assign(new Error(shape.reason || "posting_shape_changed"),{code:shape.reason || "posting_shape_changed",status:409});
  }
  return shape;
}

export async function createInteractivePostingCommand({
  db = null,
  businessId,
  actorId = null,
  selectedQboAccountId,
  selectedQboAccountName = null,
  selectedQboAccountType = null,
  merchantSnapshot = {},
  rememberForFuture = true,
  groupSnapshotToken = null,
  transactionIds = [],
  expectedRowVersions = {},
  idempotencyKey = null,
  correlationId = null,
  requestedAt = new Date(),
} = {}) {
  db ||= await getDefaultSupabase();
  const ids = uniqueSortedIds(transactionIds);
  if (!db) {
    const err = new Error("db is required.");
    err.status = 400;
    err.code = "missing_db";
    throw err;
  }
  if (!businessId) {
    const err = new Error("Missing business id.");
    err.status = 400;
    err.code = "missing_business_id";
    throw err;
  }
  if (!ids.length) {
    const err = new Error("No transactions selected.");
    err.status = 400;
    err.code = "interactive_posting_empty_selection";
    throw err;
  }
  const splitAuthority = !selectedQboAccountId && rememberForFuture === false && ids.length === 1 && merchantSnapshot?.requested_action
    ? await loadSplitCommandAuthority(db,businessId,ids[0]) : null;
  if (!selectedQboAccountId && !splitAuthority) {
    const err = new Error("Missing selected account.");
    err.status = 400;
    err.code = "interactive_posting_missing_account";
    throw err;
  }

  const operationId = buildInteractivePostingOperationId({
    businessId,
    transactionIds: ids,
    selectedQboAccountId,
    idempotencyKey,
  });
  const requestedIso = nowIso(requestedAt);
  const account = await fetchQboAccount(db, businessId, selectedQboAccountId);
  if (!splitAuthority && !account?.qbo_account_id) {
    const err = new Error("The approved QuickBooks account is unavailable for this business.");
    err.code = "final_qbo_account_not_found";
    err.status = 409;
    throw err;
  }
  if (account?.active === false) {
    const err = new Error("The approved QuickBooks account is inactive.");
    err.code = "final_qbo_account_inactive";
    err.status = 409;
    throw err;
  }
  const snapshot = {
    ...(merchantSnapshot || {}),
    ...(splitAuthority ? {accounting_authority:"confirmed_split",posting_shape_binding:splitAuthority.binding} : {}),
    group_snapshot_token: groupSnapshotToken || merchantSnapshot?.group_snapshot_token || null,
    correlation_id: correlationId || merchantSnapshot?.correlation_id || null,
  };
  const command = {
    operation_id: operationId,
    business_id: businessId,
    command_type: INTERACTIVE_POSTING_COMMAND_TYPE,
    transaction_ids: ids,
    selected_qbo_account_id: selectedQboAccountId ? String(selectedQboAccountId) : null,
    selected_qbo_account_name: account?.name || selectedQboAccountName || null,
    selected_qbo_account_type: selectedQboAccountType || account?.account_type || null,
    merchant_snapshot: snapshot,
    expected_row_versions: expectedRowVersions || {},
    remember_for_future: rememberForFuture !== false,
    actor_id: actorId || null,
    idempotency_key: idempotencyKey || null,
    requested_at: requestedIso,
    state: INTERACTIVE_COMMAND_STATES.ACCEPTED,
    stage: INTERACTIVE_COMMAND_STATES.ACCEPTED,
    stage_started_at: requestedIso,
    event_timeline: [],
    child_operations: {},
    transaction_results: {},
    created_at: requestedIso,
    updated_at: requestedIso,
  };
  command.event_timeline = [timelineEvent({ command, event: "command_accept_started", at: requestedIso })];

  if (db.store) {
    const rows = tableStore(db, "bookkeeping_interactive_posting_commands");
    const existing = rows.find((row) => row.operation_id === operationId);
    if (existing) return { ok: true, reused: true, command: { ...existing }, operation_id: operationId };
    rows.push({ ...command });
    const stored = rows.find((row) => row.operation_id === operationId);
    stored.event_timeline.push(timelineEvent({ command: stored, event: "command_committed", at: requestedIso }));
    return { ok: true, reused: false, command: { ...stored }, operation_id: operationId };
  }

  const { data, error } = await db
    .from("bookkeeping_interactive_posting_commands")
    .insert(command)
    .select("*")
    .maybeSingle();
  if (error) {
    const duplicate = String(error?.code || "") === "23505" || /duplicate key/i.test(String(error?.message || ""));
    if (!duplicate) throw error;
    const existing = await fetchInteractivePostingCommand({ db, operationId });
    return { ok: true, reused: true, command: existing, operation_id: operationId };
  }
  await appendInteractivePostingCommandEvent({ db, operationId, event: "command_committed", at: requestedIso });
  await appendInteractivePostingCommandEvent({ db, operationId, event: "worker_notified", at: new Date() });
  return { ok: true, reused: false, command: data, operation_id: operationId };
}

export async function requestInteractiveTransactionPosting({
  db = null,
  businessId,
  transactionId,
  actorId = null,
  auditSource = "books_review",
  idempotencyKey = null,
  allowReviewedSoftDuplicate = false,
} = {}) {
  db ||= await getDefaultSupabase();
  if (!businessId || !transactionId) {
    const error = new Error("missing_posting_scope");
    error.code = "missing_posting_scope";
    error.status = 400;
    throw error;
  }
  const [rowResult, bankResult, jobResult] = await Promise.all([
    db.from("transaction_categorizations")
      .select("transaction_id,business_id,status,final_qbo_account_id,final_qbo_account_name,post_after,post_error,meta,qbo_txn_id,decided_by,updated_at")
      .eq("business_id", businessId)
      .eq("transaction_id", transactionId)
      .maybeSingle(),
    db.from("bank_transactions")
      .select("id,date,direction,pending,amount,plaid_account_id")
      .eq("business_id", businessId)
      .eq("id", transactionId)
      .maybeSingle(),
    db.from("bookkeeping_posting_jobs")
      .select("id,state,scheduled_at,next_attempt_at,lease_owner,lease_expires_at,blocking_code,last_error_code,qbo_intent_id,qbo_request_id,qbo_txn_id")
      .eq("business_id", businessId)
      .eq("transaction_id", transactionId)
      .maybeSingle(),
  ]);
  const { data: storedRow, error: rowError } = rowResult;
  if (rowError) throw rowError;
  if (bankResult.error) throw bankResult.error;
  if (jobResult.error) throw jobResult.error;
  if (!storedRow) {
    const error = new Error("transaction_not_found");
    error.code = "transaction_not_found";
    error.status = 404;
    throw error;
  }
  const row = {
    ...storedRow,
    direction: bankResult.data?.direction || null,
    pending: bankResult.data?.pending === true,
    signed_amount: bankResult.data?.amount ?? null,
    posting_job: jobResult.data || null,
  };
  if (row.meta?.taxonomy_type === "split_transaction" && !row.final_qbo_account_id) {
    row.provider_free_preflight=splitCommandPreflight(await loadSplitCommandAuthority(db,businessId,transactionId));
  }
  const action = deriveBookkeepingPostingAction(row);
  const forceDecision = row.meta?.duplicate_override_decision || row.meta?.incoming_deposit_resolution;
  const durableDuplicateOverride = forceDecision?.decision === "categorize_as_new_despite_duplicate_risk" &&
    forceDecision?.decision_version >= 3 &&
    Array.isArray(forceDecision?.reviewed_candidates) &&
    forceDecision.reviewed_candidates.length > 0;
  const reviewMaterial = forceDecision?.transaction_fingerprint;
  if (durableDuplicateOverride && reviewMaterial && (
    forceDecision.business_id !== businessId || forceDecision.transaction_id !== transactionId ||
    forceDecision.selected_qbo_account_id !== row.final_qbo_account_id ||
    reviewMaterial.date !== bankResult.data?.date || Number(reviewMaterial.amount) !== Number(bankResult.data?.amount) ||
    reviewMaterial.direction !== bankResult.data?.direction || reviewMaterial.plaid_account_id !== bankResult.data?.plaid_account_id)) {
    throw Object.assign(new Error("duplicate_review_transaction_changed"), { code: "duplicate_review_transaction_changed", status: 409 });
  }
  const reviewedSoftDuplicate = durableDuplicateOverride ||
    (allowReviewedSoftDuplicate === true && (
      forceDecision?.source === "monthly_review_force_post" &&
      forceDecision?.decision_version >= 2 &&
      forceDecision?.duplicate_risk_acknowledged === true &&
      forceDecision?.candidate_disposition === "rejected_as_distinct_transaction" &&
      Boolean(forceDecision?.reviewed_duplicate_candidate_id)
    ));
  if ((!reviewedSoftDuplicate && !["post_now", "retry_posting"].includes(action.permitted_action)) || (!reviewedSoftDuplicate && action.posting_eligible !== true)) {
    const error = new Error(action.disabled_reason || "posting_action_not_permitted");
    error.code = action.safe_failure_classification || "posting_action_not_permitted";
    error.status = 409;
    error.postingAction = action;
    throw error;
  }
  await assertInteractivePostingCommandSchema({ db });
  const decision = await createInteractivePostingCommand({
    db,
    businessId,
    actorId,
    selectedQboAccountId: row.final_qbo_account_id,
    selectedQboAccountName: row.final_qbo_account_name,
    merchantSnapshot: {
      audit_source: auditSource,
      requested_action: reviewedSoftDuplicate ? "post_reviewed_soft_duplicate" : action.permitted_action,
      force_soft_duplicate_override: reviewedSoftDuplicate,
      duplicate_override_decision: durableDuplicateOverride ? forceDecision : null,
      posting_intent_id: jobResult.data?.qbo_intent_id || null,
      qbo_request_id: jobResult.data?.qbo_request_id || null,
    },
    rememberForFuture: false,
    transactionIds: [transactionId],
    expectedRowVersions: { [transactionId]: row.updated_at },
    idempotencyKey: idempotencyKey || `manual-post:${transactionId}:${forceDecision?.request_id || forceDecision?.idempotency_key || row.meta?.distinct_charge_schedule?.idempotency_key || row.updated_at || "current"}`,
  });
  // Resume only known preparation failures under the same identity, before any
  // child operation, provider boundary or receipt. All current accounting and
  // candidate guards still run before execution.
  const legacyPreProviderFailure = decision.reused === true &&
    decision.command?.state === INTERACTIVE_COMMAND_STATES.FAILED &&
    !hasActualProviderWriteBoundary(decision.command) &&
    decision.command?.selected_qbo_account_id === row.final_qbo_account_id &&
    ["qbo_account_not_eligible", "posting_action_not_permitted", "interactive_posting_child_result_missing", "manual_post_not_completed", "duplicate_candidate_changed_review_again", "row_changed", "posting_preview_changed", "duplicate_owner_recheck_unavailable", "duplicate_preflight_unavailable", "missing_qbo_account_mapping", "missing_source_qbo_account"].includes(decision.command?.failure_code) &&
    (decision.command?.failure_code !== "duplicate_candidate_changed_review_again" || hasCurrentDuplicateReview(row)) &&
    Object.values(decision.command?.child_operations || {}).every((value) => !value) &&
    (decision.command?.qbo_receipt_ids || []).length === 0;
  if (legacyPreProviderFailure) {
    await updateInteractiveCommand({
      db,
      operationId: decision.operation_id,
      states: [INTERACTIVE_COMMAND_STATES.FAILED],
      patch: {
        expected_row_versions: { ...decision.command.expected_row_versions, [transactionId]: row.updated_at },
        merchant_snapshot: { ...decision.command.merchant_snapshot, duplicate_override_decision: durableDuplicateOverride ? forceDecision : null,
          force_soft_duplicate_override: reviewedSoftDuplicate },
        state: INTERACTIVE_COMMAND_STATES.ACCEPTED,
        stage: INTERACTIVE_COMMAND_STATES.ACCEPTED,
        stage_started_at: nowIso(),
        claimed_at: null,
        lease_owner: null,
        lease_expires_at: null,
        terminal_at: null,
        next_attempt_at: null,
        failure_code: null,
        failure_message: null,
      },
    });
    await appendInteractivePostingCommandEvent({
      db,
      operationId: decision.operation_id,
      event: "legacy_pre_provider_validation_resumed",
      extra: { prior_failure_code: decision.command?.failure_code, prior_results: decision.command?.transaction_results, prior_review_request_id: decision.command?.merchant_snapshot?.duplicate_override_decision?.request_id || null, review_request_id: forceDecision?.request_id || null, provider_boundary_evidence: false },
    });
  }
  return {
    ok: true,
    accepted: true,
    status: "accepted",
    posting_intent_id: decision.operation_id,
    operation_id: decision.operation_id,
    request_id: decision.operation_id,
    posting_state: decision.command?.state || INTERACTIVE_COMMAND_STATES.ACCEPTED,
    newly_created: decision.reused !== true,
    reused: decision.reused === true,
    immediate_processing_requested: true,
    next_status_check_at: new Date(Date.now() + 1500).toISOString(),
    transaction_id: transactionId,
    prior_state: row.status,
    posting_action: action,
  };
}

export async function assertInteractivePostingCommandSchema({ db = null } = {}) {
  db ||= await getDefaultSupabase();
  if (db?.store) {
    if (!Array.isArray(db.store.bookkeeping_interactive_posting_commands)) {
      const err = new Error("Required interactive posting command storage is unavailable.");
      err.code = "interactive_posting_schema_required";
      err.status = 503;
      throw err;
    }
    return { ok: true };
  }
  const { error } = await db
    .from("bookkeeping_interactive_posting_commands")
    .select("operation_id")
    .limit(1);
  if (!error) return { ok: true };
  const err = new Error("Required interactive posting command storage is unavailable.");
  err.code = "interactive_posting_schema_required";
  err.status = 503;
  err.dbCode = error.code || null;
  err.dbMessage = error.message || null;
  err.dbDetails = error.details || null;
  err.dbHint = error.hint || null;
  err.table = "bookkeeping_interactive_posting_commands";
  err.cause = error;
  throw err;
}

export async function fetchInteractivePostingCommand({ db = null, operationId, businessId = null, maybe = false } = {}) {
  db ||= await getDefaultSupabase();
  if (!operationId) return null;
  if (db.store) {
    const rows = tableStore(db, "bookkeeping_interactive_posting_commands");
    const row = rows.find((item) => item.operation_id === operationId && (!businessId || item.business_id === businessId));
    if (!row && !maybe) {
      const err = new Error("interactive_posting_command_not_found");
      err.status = 404;
      throw err;
    }
    return row ? { ...row } : null;
  }
  let query = db.from("bookkeeping_interactive_posting_commands").select("*").eq("operation_id", operationId);
  if (businessId) query = query.eq("business_id", businessId);
  const { data, error } = await query.maybeSingle();
  if (error) throw error;
  if (!data && !maybe) {
    const err = new Error("interactive_posting_command_not_found");
    err.status = 404;
    throw err;
  }
  return data || null;
}

async function updateInteractiveCommand({ db = null, operationId, patch = {}, states = null } = {}) {
  db ||= await getDefaultSupabase();
  const nextPatch = { ...patch, updated_at: patch.updated_at || nowIso() };
  if (db.store) {
    const rows = tableStore(db, "bookkeeping_interactive_posting_commands");
    const row = rows.find((item) => item.operation_id === operationId);
    if (!row) return null;
    if (states && !states.includes(row.state)) return null;
    Object.assign(row, nextPatch);
    return { ...row };
  }
  let query = db.from("bookkeeping_interactive_posting_commands").update(nextPatch).eq("operation_id", operationId);
  if (states?.length) query = query.in("state", states);
  const { data, error } = await query.select("*").maybeSingle();
  if (error) throw error;
  return data || null;
}

export async function claimInteractivePostingCommand({
  db = null,
  operationId,
  workerId = serviceIdentity(),
  now = new Date(),
  leaseSeconds = 120,
} = {}) {
  db ||= await getDefaultSupabase();
  const nowText = nowIso(now);
  if (db.store) {
    const rows = tableStore(db, "bookkeeping_interactive_posting_commands");
    const row = rows.find((item) => item.operation_id === operationId);
    if (!row) return null;
    const leaseExpired = !row.lease_expires_at || Date.parse(row.lease_expires_at) <= Date.parse(nowText);
    const retryDue = !row.next_attempt_at || Date.parse(row.next_attempt_at) <= Date.parse(nowText);
    if (!ACTIVE_STATES.has(row.state) || !leaseExpired || !retryDue) return null;
    row.state = INTERACTIVE_COMMAND_STATES.CLAIMED;
    row.stage = INTERACTIVE_COMMAND_STATES.CLAIMED;
    row.stage_started_at = nowText;
    row.claimed_at ||= nowText;
    row.lease_owner = workerId;
    row.lease_expires_at = new Date(Date.parse(nowText) + leaseSeconds * 1000).toISOString();
    row.attempt_count = Number(row.attempt_count || 0) + 1;
    row.last_heartbeat_at = nowText;
    row.failure_code = null;
    row.failure_message = null;
    row.updated_at = nowText;
    row.event_timeline = [...(row.event_timeline || []), timelineEvent({ command: row, event: "claim_succeeded", at: nowText })];
    return { ...row };
  }
  const { data, error } = await db.rpc("claim_bookkeeping_interactive_posting_command", {
    p_operation_id: operationId,
    p_worker_id: workerId,
    p_now: nowText,
    p_lease_seconds: leaseSeconds,
  });
  if (error) throw error;
  const command = Array.isArray(data) ? data[0] : data;
  if (!command?.operation_id) return null;
  await appendInteractivePostingCommandEvent({ db, operationId, event: "claim_succeeded", at: nowText });
  return command;
}

export async function claimInteractivePostingCommands({
  db = null,
  workerId = serviceIdentity(),
  batchSize = 5,
  now = new Date(),
  leaseSeconds = 120,
} = {}) {
  db ||= await getDefaultSupabase();
  const nowText = nowIso(now);
  if (db.store) {
    const rows = tableStore(db, "bookkeeping_interactive_posting_commands")
      .filter((row) => ACTIVE_STATES.has(row.state))
      .sort((a, b) => String(a.next_attempt_at || a.created_at).localeCompare(String(b.next_attempt_at || b.created_at)))
      .slice(0, Math.max(1, batchSize));
    const claimed = [];
    for (const row of rows) {
      const command = await claimInteractivePostingCommand({ db, operationId: row.operation_id, workerId, now, leaseSeconds });
      if (command) claimed.push(command);
    }
    return claimed;
  }
  const { data, error } = await db.rpc("claim_bookkeeping_interactive_posting_commands", {
    p_worker_id: workerId,
    p_batch_size: batchSize,
    p_now: nowText,
    p_lease_seconds: leaseSeconds,
  });
  if (error) throw error;
  return Array.isArray(data) ? data : [];
}

async function setCommandStage({ db, command, state, stage = state, extra = {}, event = null } = {}) {
  const at = nowIso();
  const terminal = TERMINAL_STATES.has(state);
  const next = await updateInteractiveCommand({
    db,
    operationId: command.operation_id,
    patch: {
      state,
      stage,
      stage_started_at: at,
      last_heartbeat_at: at,
      lease_expires_at: terminal ? null : command.lease_expires_at || null,
      terminal_at: terminal ? at : null,
      ...extra,
    },
  });
  if (event) await appendInteractivePostingCommandEvent({ db, operationId: command.operation_id, event, at });
  return next || { ...command, state, stage, ...extra };
}

async function fetchReceiptRows(db, businessId, transactionIds) {
  if (db.store?.qbo_posted_transactions) {
    return db.store.qbo_posted_transactions.filter(
      (row) => row.business_id === businessId && transactionIds.includes(String(row.transaction_id)) && row.status === "posted"
    );
  }
  const { data, error } = await db
    .from("qbo_posted_transactions")
    .select("id,transaction_id,status,qbo_txn_id,qbo_txn_type,qbo_sync_token,request_id,posted_at")
    .eq("business_id", businessId)
    .in("transaction_id", transactionIds)
    .eq("status", "posted");
  if (error) throw error;
  return data || [];
}

export async function reconcileInteractivePostingCommandFromReceipts({ db = null, businessId, operationId, finalizeCategorization = null } = {}) {
  db ||= await getDefaultSupabase();
  const command = await fetchInteractivePostingCommand({ db, businessId, operationId });
  const transactionIds = uniqueSortedIds(command.transaction_ids);
  const receipts = await fetchReceiptRows(db, businessId, transactionIds);
  const receiptsByTransaction = new Map(receipts.map((row) => [String(row.transaction_id), row]));
  if (!transactionIds.length || transactionIds.some((id) => !receiptsByTransaction.get(id)?.qbo_txn_id)) {
    const error = new Error("authoritative_qbo_receipt_required");
    error.code = "authoritative_qbo_receipt_required";
    error.status = 409;
    throw error;
  }
  if (!finalizeCategorization) {
    ({ finalizeCategorizationAfterQboSuccess: finalizeCategorization } = await import("../../jobs/booksPost.cron.js"));
  }
  const transactionResults = { ...(command.transaction_results || {}) };
  const childOperations = { ...(command.child_operations || {}) };
  for (const transactionId of transactionIds) {
    const receipt = receiptsByTransaction.get(transactionId);
    let item = null;
    if (db.store) {
      item = tableStore(db, "transaction_categorizations").find(
        (row) => row.business_id === businessId && String(row.transaction_id) === transactionId
      ) || null;
    } else {
      const { data, error: itemError } = await db
        .from("transaction_categorizations")
        .select("transaction_id,status,qbo_txn_id,qbo_txn_type,posted_at,post_error,meta,updated_at")
        .eq("business_id", businessId)
        .eq("transaction_id", transactionId)
        .maybeSingle();
      if (itemError) throw itemError;
      item = data;
    }
    await finalizeCategorization({
      db,
      item,
      businessId,
      transactionId,
      requestId: receipt.request_id || childOperations[transactionId] || `qbo:${receipt.qbo_txn_id}`,
      qboTxnId: receipt.qbo_txn_id,
      qboTxnType: receipt.qbo_txn_type,
      postedAt: receipt.posted_at || nowIso(),
      manual: true,
    });
    const childId = childOperations[transactionId] || receipt.request_id || `qbo:${receipt.qbo_txn_id}`;
    childOperations[transactionId] = childId;
    transactionResults[transactionId] = {
      transaction_id: transactionId,
      parent_operation_id: operationId,
      child_operation_id: childId,
      state: "posted",
      posted: true,
      retryable: false,
      ambiguous: false,
      safe_reason_code: null,
      safe_message: "Posted to QuickBooks",
      action: null,
      internal_reason_code: "reconciled_from_authoritative_receipt",
      qbo_txn_id: receipt.qbo_txn_id,
      qbo_txn_type: receipt.qbo_txn_type || null,
      posted_at: receipt.posted_at || null,
    };
  }
  const reconciled = await setCommandStage({
    db,
    command,
    state: INTERACTIVE_COMMAND_STATES.POSTED,
    stage: "completed_with_warning",
    event: "operation_completed",
    extra: {
      posted_transaction_ids: transactionIds,
      qbo_receipt_ids: receipts.map((row) => row.id).filter(Boolean),
      child_operations: childOperations,
      transaction_results: transactionResults,
      failure_code: null,
      failure_message: null,
      merchant_snapshot: { ...command.merchant_snapshot, receipt_reconciliation: { reason: "reconciled_from_authoritative_receipt", at: nowIso() } },
    },
  });
  return { ok: true, status: "completed_with_warning", operation_id: operationId, posted_transaction_ids: transactionIds, command: reconciled };
}

export async function processInteractivePostingCommand({
  db = null,
  operationId,
  workerId = serviceIdentity(),
  duplicatePreflight = null,
  postTransactionNow,
  claimedCommand = null,
  runApprovalOperation = runMerchantBacklogApprovalOperation,
  persistRememberedRule = null,
  validateTransactionPost = validateDirectTransactionPost,
} = {}) {
  db ||= await getDefaultSupabase();
  if (!duplicatePreflight && runApprovalOperation === runMerchantBacklogApprovalOperation) {
    duplicatePreflight = await getDefaultDuplicatePreflight();
  }
  if (!operationId) return { ok: false, claimed: false, reason: "missing_operation_id" };
  const claimed = claimedCommand?.operation_id === operationId
    ? claimedCommand
    : await claimInteractivePostingCommand({ db, operationId, workerId });
  if (!claimed) return { ok: true, claimed: false, operation_id: operationId };
  let command = claimed;
  const transactionIds = uniqueSortedIds(command.transaction_ids);
  let activeTransactionId = null;
  const transactionResults = { ...(command.transaction_results || {}) };
  const childOperations = { ...(command.child_operations || {}) };
  try {
    const acceptedAt = Date.parse(command.requested_at || command.created_at || "");
    await appendInteractivePostingCommandEvent({
      db,
      operationId,
      event: "worker_claimed",
      extra: { queue_wait_ms: Number.isFinite(acceptedAt) ? Math.max(0, Date.now() - acceptedAt) : null },
    });
    command = await setCommandStage({ db, command, state: INTERACTIVE_COMMAND_STATES.PROCESSING, stage: "validation", event: "validation_completed" });
    // A row-level Post Now command is already an approved bookkeeping decision.
    // Re-running merchant backlog approval here incorrectly applies its
    // expense-only account policy to valid income deposits. Revalidate the
    // persisted transaction/account authority, then let the canonical poster
    // perform the remaining receipt, lease, duplicate, and payload checks.
    const decision = isDirectTransactionPostCommand(command)
      ? await validateTransactionPost({ db, command, transactionIds })
      : await runApprovalOperation({
        db,
        businessId: command.business_id,
        actorId: command.actor_id,
        selectedQboAccountId: command.selected_qbo_account_id,
        // Remembered rules are auxiliary and are persisted only after the
        // authoritative QBO receipt has been recorded.
        rememberForFuture: false,
        groupSnapshotToken: command.merchant_snapshot?.group_snapshot_token || null,
        transactionIds,
        exclusionIds: Array.isArray(command.merchant_snapshot?.exclusion_ids) ? command.merchant_snapshot.exclusion_ids : [],
        expectedRowVersions: command.expected_row_versions || {},
        idempotencyKey: command.idempotency_key,
        duplicatePreflight,
        graceHours: 0,
        operationId: command.operation_id,
        interactive: true,
        correlationId: command.merchant_snapshot?.correlation_id || null,
      });
    await appendInteractivePostingCommandEvent({ db, operationId, event: "decision_saved", extra: { blocked_count: decision.blocked_count || 0 } });
    await appendInteractivePostingCommandEvent({ db, operationId, event: "duplicate_preflight_completed" });
    const blocked = Array.isArray(decision.blocked) ? decision.blocked : [];
    const readyRows = [
      ...(Array.isArray(decision.scheduled) ? decision.scheduled : []),
    ].filter((row) => row?.transaction_id && !blocked.some((blockedRow) => blockedRow.transaction_id === row.transaction_id));

    if (!readyRows.length) {
      const existingReceipts = await fetchReceiptRows(db, command.business_id, transactionIds);
      const receiptIds = existingReceipts.map((row) => row.id).filter(Boolean);
      const receiptTransactionIds = new Set(existingReceipts.map((row) => String(row.transaction_id)));
      if (transactionIds.length > 0 && transactionIds.every((id) => receiptTransactionIds.has(id))) {
        const reconciledResults = { ...transactionResults };
        const reconciledChildren = { ...childOperations };
        for (const id of transactionIds) {
          const receipt = existingReceipts.find((row) => String(row.transaction_id) === id);
          const childId = reconciledChildren[id] || `qbo:${receipt.qbo_txn_id}`;
          reconciledChildren[id] = childId;
          reconciledResults[id] = {
            transaction_id: id,
            parent_operation_id: operationId,
            child_operation_id: childId,
            state: "posted",
            posted: true,
            retryable: false,
            ambiguous: false,
            safe_reason_code: null,
            safe_message: "Posted to QuickBooks",
            action: null,
            internal_reason_code: blocked[0]?.reason || null,
            qbo_txn_id: receipt.qbo_txn_id,
            qbo_txn_type: receipt.qbo_txn_type || null,
            posted_at: receipt.posted_at || null,
          };
        }
        command = await setCommandStage({
          db,
          command,
          state: INTERACTIVE_COMMAND_STATES.POSTED,
          stage: "completed_with_warning",
          event: "operation_completed",
          extra: {
            posted_transaction_ids: transactionIds,
            qbo_receipt_ids: receiptIds,
            child_operations: reconciledChildren,
            transaction_results: reconciledResults,
            failure_code: null,
            failure_message: null,
          },
        });
        return { ok: true, operation_id: operationId, status: "completed_with_warning", posted_transaction_ids: transactionIds, qbo_receipt_ids: receiptIds, command };
      }
      const reason = blocked[0]?.reason || "interactive_posting_no_rows_ready";
      await markMerchantBacklogApprovalOperationFailed({
        db,
        businessId: command.business_id,
        operationId,
        transactionIds,
        reasonCode: reason,
        message: reason,
      });
      await setCommandStage({
        db,
        command,
        state: INTERACTIVE_COMMAND_STATES.BLOCKED,
        stage: INTERACTIVE_COMMAND_STATES.BLOCKED,
        extra: { failure_code: reason, failure_message: sanitizeMessage(reason) },
      });
      return { ok: false, operation_id: operationId, blocked, reason };
    }

    const poster = postTransactionNow || (async () => {
      throw new Error("interactive_posting_missing_poster");
    });
    const postedIds = [];
    for (const row of readyRows) {
      activeTransactionId = row.transaction_id;
      command = await setCommandStage({ db, command, state: INTERACTIVE_COMMAND_STATES.POSTING, stage: "posting" });
      // The child poster still performs duplicate/vendor/authorization gates.
      // Do not label this as a provider write until that child emits its own
      // qbo_write_started event.
      await appendInteractivePostingCommandEvent({ db, operationId, event: "posting_execution_started", extra: { transaction_id: row.transaction_id } });
      const result = await poster({
        businessId: command.business_id,
        transactionId: row.transaction_id,
        confirmPostAnyway: false,
        createNewIncomeOverride: command.merchant_snapshot?.force_soft_duplicate_override === true,
        operationId,
        childOperationId: command.merchant_snapshot?.qbo_request_id || null,
        onProviderWriteStarted: async ({ requestId, qboTxnType }) => {
          childOperations[row.transaction_id] = requestId || command.merchant_snapshot?.qbo_request_id || null;
          await appendInteractivePostingCommandEvent({
            db,
            operationId,
            event: "qbo_write_started",
            extra: { transaction_id: row.transaction_id, child_operation_id: childOperations[row.transaction_id], qbo_request_id: requestId || null, qbo_txn_type: qboTxnType || null },
          });
        },
      });
      const childOperationId = result?.child_operation_id || result?.qbo_request_id || null;
      if (!childOperationId) {
        const err = new Error("interactive_posting_child_result_missing");
        err.code = "interactive_posting_child_result_missing";
        throw err;
      }
      childOperations[row.transaction_id] = childOperationId;
      transactionResults[row.transaction_id] = {
        transaction_id: row.transaction_id,
        parent_operation_id: operationId,
        child_operation_id: childOperationId,
        state: result?.ok === true && result?.qbo_txn_id ? "posted" : "failed",
        posted: result?.ok === true && Boolean(result?.qbo_txn_id),
        retryable: false,
        ambiguous: false,
        safe_reason_code: result?.ok === true && result?.qbo_txn_id ? null : "qbo_posting_failed",
        safe_message: result?.ok === true && result?.qbo_txn_id ? "Posted to QuickBooks" : "QuickBooks could not complete this posting. Nothing was posted. Try again.",
        action: result?.ok === true && result?.qbo_txn_id ? null : "retry",
        internal_reason_code: result?.error || null,
        qbo_txn_id: result?.qbo_txn_id || null,
        qbo_txn_type: result?.qbo_txn_type || null,
        posted_at: result?.posted_at || null,
      };
      command = await updateInteractiveCommand({
        db,
        operationId,
        patch: { child_operations: childOperations, transaction_results: transactionResults },
      }) || command;
      await appendInteractivePostingCommandEvent({
        db,
        operationId,
        event: "qbo_create_completed",
        extra: { transaction_id: row.transaction_id, qbo_txn_id: result?.qbo_txn_id || null },
      });
      if (result?.ok !== true || !result.qbo_txn_id) {
        const err = new Error(result?.error || "interactive_posting_no_receipt");
        err.code = "interactive_posting_no_receipt";
        throw err;
      }
      postedIds.push(row.transaction_id);
    }
    const receipts = await fetchReceiptRows(db, command.business_id, transactionIds);
    const receiptIds = receipts.map((row) => row.id).filter(Boolean);
    await appendInteractivePostingCommandEvent({ db, operationId, event: "receipt_persisted", extra: { receipt_count: receiptIds.length } });
    let auxiliaryWarning = null;
    const ruleAlreadySaved = command.merchant_snapshot?.reusable_rule?.ok === true && Boolean(command.merchant_snapshot?.reusable_rule?.rule?.id);
    if (command.remember_for_future === true && !ruleAlreadySaved) {
      const ruleWriter = persistRememberedRule || (runApprovalOperation === runMerchantBacklogApprovalOperation ? persistMerchantApprovalVendorRule : null);
      if (ruleWriter) {
        try {
          const ruleResult = await ruleWriter({
            db,
            businessId: command.business_id,
            actorId: command.actor_id,
            selectedQboAccountId: command.selected_qbo_account_id,
            groupSnapshotToken: command.merchant_snapshot?.group_snapshot_token || null,
            transactionIds,
            exclusionIds: Array.isArray(command.merchant_snapshot?.exclusion_ids) ? command.merchant_snapshot.exclusion_ids : [],
          });
          if (ruleResult?.ok === false) {
            auxiliaryWarning = "vendor_rule_update_failed";
            await appendInteractivePostingCommandEvent({ db, operationId, event: "auxiliary_warning", extra: { warning: auxiliaryWarning } });
          } else {
            await appendInteractivePostingCommandEvent({
              db,
              operationId,
              event: ruleResult?.action === "noop" ? "vendor_rule_noop" : "vendor_rule_upserted",
            });
          }
        } catch {
          auxiliaryWarning = "vendor_rule_update_failed";
          await appendInteractivePostingCommandEvent({ db, operationId, event: "auxiliary_warning", extra: { warning: auxiliaryWarning } });
        }
      }
    }
    command = await setCommandStage({
      db,
      command,
      state: INTERACTIVE_COMMAND_STATES.POSTED,
      stage: auxiliaryWarning ? "completed_with_warning" : INTERACTIVE_COMMAND_STATES.POSTED,
      event: "operation_completed",
      extra: {
        posted_transaction_ids: postedIds,
        qbo_receipt_ids: receiptIds,
        failure_code: null,
        failure_message: null,
        child_operations: childOperations,
        transaction_results: transactionResults,
        warnings: auxiliaryWarning ? [auxiliaryWarning] : [],
      },
    });
    return { ok: true, operation_id: operationId, status: auxiliaryWarning ? "completed_with_warning" : "completed", warning: auxiliaryWarning, posted_transaction_ids: postedIds, qbo_receipt_ids: receiptIds, command };
  } catch (err) {
    const code = err?.code || err?.message || "interactive_posting_failed";
    const existingReceipts = await fetchReceiptRows(db, command.business_id, transactionIds).catch(() => []);
    const receiptTransactionIds = new Set(existingReceipts.map((row) => String(row.transaction_id)));
    if (transactionIds.length > 0 && transactionIds.every((id) => receiptTransactionIds.has(id))) {
      const receiptIds = existingReceipts.map((row) => row.id).filter(Boolean);
      for (const id of transactionIds) {
        const receipt = existingReceipts.find((row) => String(row.transaction_id) === id);
        const childId = childOperations[id] || err?.child_operation_id || err?.qbo_request_id || `qbo:${receipt.qbo_txn_id}`;
        childOperations[id] = childId;
        transactionResults[id] = {
          transaction_id: id,
          parent_operation_id: operationId,
          child_operation_id: childId,
          state: "posted",
          posted: true,
          retryable: false,
          ambiguous: false,
          safe_reason_code: null,
          safe_message: "Posted to QuickBooks",
          action: null,
          internal_reason_code: code,
          qbo_txn_id: receipt.qbo_txn_id,
          qbo_txn_type: receipt.qbo_txn_type || null,
          posted_at: receipt.posted_at || null,
        };
      }
      command = await setCommandStage({
        db,
        command,
        state: INTERACTIVE_COMMAND_STATES.POSTED,
        stage: "completed_with_warning",
        event: "operation_completed",
        extra: {
          posted_transaction_ids: transactionIds,
          qbo_receipt_ids: receiptIds,
          child_operations: childOperations,
          transaction_results: transactionResults,
          failure_code: null,
          failure_message: null,
        },
      });
      return { ok: true, operation_id: operationId, status: "completed_with_warning", warning: code, posted_transaction_ids: transactionIds, qbo_receipt_ids: receiptIds, command };
    }
    if (activeTransactionId) {
      const failure = postingFailureResult({
        transactionId: activeTransactionId,
        error: err,
        childOperationId: childOperations[activeTransactionId] || err?.child_operation_id || err?.qbo_request_id || null,
        providerWriteStarted: hasActualProviderWriteBoundary(command, activeTransactionId),
      });
      failure.parent_operation_id = operationId;
      transactionResults[activeTransactionId] = failure;
      childOperations[activeTransactionId] = failure.child_operation_id;
    } else if (code === "posting_action_not_permitted") {
      for (const transactionId of transactionIds) {
        const failure = postingFailureResult({ transactionId, error: err });
        failure.parent_operation_id = operationId;
        transactionResults[transactionId] = failure;
      }
    }
    await markMerchantBacklogApprovalOperationFailed({
      db,
      businessId: command.business_id,
      operationId,
      transactionIds,
      reasonCode: code,
      message: err?.message || String(err),
    }).catch(() => null);
    await setCommandStage({
      db,
      command,
      state: INTERACTIVE_COMMAND_STATES.FAILED,
      stage: INTERACTIVE_COMMAND_STATES.FAILED,
      extra: {
        failure_code: code,
        failure_message: activeTransactionId ? transactionResults[activeTransactionId]?.safe_message : sanitizeMessage(err?.message || code),
        child_operations: childOperations,
        transaction_results: transactionResults,
      },
    });
    return { ok: false, operation_id: operationId, error: code, message: sanitizeMessage(err?.message || code) };
  }
}

export async function getInteractivePostingCommandStatus({ db = null, businessId, operationId } = {}) {
  db ||= await getDefaultSupabase();
  const command = await fetchInteractivePostingCommand({ db, businessId, operationId });
  const selectedIds = uniqueSortedIds(command.transaction_ids);
  const receipts = await fetchReceiptRows(db, businessId, selectedIds);
  const receiptTransactionIds = new Set(receipts.map((row) => String(row.transaction_id)));
  const postedTransactionIds = selectedIds.filter((id) => receiptTransactionIds.has(id));
  const externallySucceeded = selectedIds.length > 0 && postedTransactionIds.length === selectedIds.length;
  const canonicalState = externallySucceeded ? INTERACTIVE_COMMAND_STATES.POSTED : command.state;
  const canonicalStage = externallySucceeded && command.state !== INTERACTIVE_COMMAND_STATES.POSTED ? "completed_with_warning" : command.stage;
  const terminal = TERMINAL_STATES.has(canonicalState);
  const active = !terminal;
  const transactionResults = Object.fromEntries(Object.entries(command.transaction_results || {}).map(([transactionId, result]) => {
    if (result?.ambiguous !== true || hasActualProviderWriteBoundary(command, transactionId)) return [transactionId, result];
    return [transactionId, {
      ...result,
      state: "retryable_failure",
      ambiguous: false,
      retryable: true,
      action: "retry",
      safe_reason_code: "qbo_posting_failed",
      safe_message: "Bizzi did not reach the QuickBooks write. This posting can be retried safely.",
    }];
  }));
  const canonicalCommand = { ...command, transaction_results: transactionResults };
  return {
    ok: true,
    operation_id: operationId,
    row_count: selectedIds.length,
    command_type: command.command_type,
    state: canonicalState,
    stage: canonicalStage,
    states: { [canonicalState]: selectedIds.length },
    terminal,
    active,
    stale: false,
    last_update_at: command.updated_at || null,
    selected_transaction_ids: selectedIds,
    posted_transaction_ids: postedTransactionIds,
    blocked_transaction_ids: canonicalState === INTERACTIVE_COMMAND_STATES.BLOCKED ? selectedIds.filter((id) => !receiptTransactionIds.has(id)) : [],
    failed_transaction_ids: canonicalState === INTERACTIVE_COMMAND_STATES.FAILED ? selectedIds.filter((id) => !receiptTransactionIds.has(id)) : [],
    failure_code: externallySucceeded ? null : command.failure_code || null,
    failure_message: externallySucceeded ? null : command.failure_message || null,
    authoritative_operation_id: operationId,
    parent_operation_id: operationId,
    child_operation_ids: Object.values(command.child_operations || {}).filter(Boolean),
    retryable: !externallySucceeded && (canonicalState === INTERACTIVE_COMMAND_STATES.RETRYABLE_FAILURE || Object.values(transactionResults).some((result) => result?.retryable === true)),
    ambiguous: !externallySucceeded && Object.values(transactionResults).some((result) => result?.ambiguous === true),
    user_message: buildInteractiveCommandUserMessage({ command: canonicalCommand, selectedIds, postedTransactionIds }),
    event_timeline: command.event_timeline || [],
    warnings: Array.isArray(command.warnings) ? command.warnings : [],
    rows: selectedIds.map((id) => ({
      ...(transactionResults[id] || {}),
      transaction_id: id,
      state: receiptTransactionIds.has(id) ? "posted" : canonicalState,
      stage: receiptTransactionIds.has(id) ? "posted" : canonicalStage,
      posted: receiptTransactionIds.has(id),
      updated_at: command.updated_at || null,
      requested_at: command.requested_at || null,
      claimed_at: command.claimed_at || null,
      lease_expires_at: command.lease_expires_at || null,
      parent_operation_id: operationId,
      child_operation_id: transactionResults[id]?.child_operation_id || command.child_operations?.[id] || null,
      failure_code: receiptTransactionIds.has(id) ? null : transactionResults[id]?.safe_reason_code || command.failure_code || null,
      failure_message: receiptTransactionIds.has(id) ? null : transactionResults[id]?.safe_message || command.failure_message || null,
      internal_reason_code: transactionResults[id]?.internal_reason_code || command.failure_code || null,
      qbo_txn_id: receipts.find((row) => String(row.transaction_id) === id)?.qbo_txn_id || null,
    })),
  };
}

function buildInteractiveCommandUserMessage({ command, selectedIds, postedTransactionIds }) {
  if (postedTransactionIds.length > 0 && postedTransactionIds.length === selectedIds.length) {
    return postedTransactionIds.length === 1 ? "1 transaction posted to QuickBooks." : `${postedTransactionIds.length} transactions posted to QuickBooks.`;
  }
  const result = Object.values(command.transaction_results || {}).find((item) => item?.safe_message);
  if (result?.safe_message) return result.safe_message;
  if (command.state === INTERACTIVE_COMMAND_STATES.BLOCKED) return "This transaction did not pass the posting safety check. Review its details before trying again.";
  if (command.state === INTERACTIVE_COMMAND_STATES.FAILED && !hasActualProviderWriteBoundary(command)) return "Bizzi could not prepare this posting. QuickBooks was not changed.";
  if (command.state === INTERACTIVE_COMMAND_STATES.FAILED) return "Bizzi could not confirm QuickBooks’ result. Reconciliation is required before retrying.";
  if (command.state === INTERACTIVE_COMMAND_STATES.RETRYABLE_FAILURE) return "Bizzi could not prepare this posting. QuickBooks was not changed.";
  return "Posting to QuickBooks.";
}
