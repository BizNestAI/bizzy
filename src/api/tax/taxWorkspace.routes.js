import { enqueueTaxHistoryImport, getTaxHistoryImportStatus, getTaxHistoryClassificationStatus } from "../../services/tax/taxQboHistory.service.js";
import { getTransactionImportProgress } from "../../services/quickbooks/qboTransactionImportProgress.js";
import { refreshUnresolvedTaxPurchaseEvidence } from "../../services/tax/taxPurchaseEvidenceRefresh.service.js";
import { hasAdminBookkeepingWriteCapability } from "../../services/adminBookkeepingAccess.js";
import { Router } from "express";
import { supabase as defaultSupabase } from "../../services/supabaseAdmin.js";
import { businessHasPaidEntitlement } from "../../services/billing/entitledBusinesses.js";
import {
  buildAndPersistTaxWorkspaceProjection,
  emptyTaxWorkspaceRecord,
  enqueueTaxWorkspaceProjection,
  getLatestTaxWorkspaceProjection,
  getTaxWorkspaceRefreshState,
  publicTaxWorkspaceProjection,
  reconcileTaxWorkspaceProjection,
  TAX_WORKSPACE_LEGACY_PROJECTION_VERSION,
  TAX_WORKSPACE_PROJECTION_VERSION,
} from "../../services/tax/taxWorkspaceProjection.service.js";
import { TaxEngineError } from "../../services/tax/taxErrors.js";
import { assertTaxBusinessAccess } from "./taxRouteUtils.js";
import { optionalTaxYear, validateBusinessIdInput } from "./taxValidation.js";
import { isValidUuid } from "../../services/tax/taxDomain.js";
import { sendTaxError, sendTaxSuccess, setTaxNoStore } from "./taxHttp.js";
import { assertInternalSchedulerAccess } from "./taxSchedulerAuth.js";
import { workspaceReadError } from "./taxWorkspaceErrors.js";
import { listProjectionEvaluatedTransactions, normalizeDeductionPagination } from "../../services/tax/taxDeductionsApi.service.js";
import { computeTaxClassificationSourceFingerprint } from "../../services/tax/taxClassificationRun.service.js";
import { synchronizeTaxDataChange, TAX_CHANGE_TYPES } from "../../services/tax/taxChangeEvents.js";
import { taxDiagnosticFingerprint, taxDiagnosticIdentity } from "../../services/tax/taxPreviewDiagnostics.js";

const router = Router();

router.post("/workspace/refresh", async (req, res) => {
  setTaxNoStore(res);
  try {
    const db = req.app?.locals?.supabase || defaultSupabase;
    const businessId = validateBusinessIdInput(req);
    assertNoConflictingBusinessIdentity(req, businessId);
    const access = await assertTaxBusinessAccess({ req, businessId, supabase: db });
    if (String(access.businessId) !== String(businessId)) throw safeError("tax_workspace_scope_conflict", 403, "Tax workspace scope does not match the authenticated business.");
    if (req.tenantContext?.mode === "admin_view" && !hasAdminBookkeepingWriteCapability(req.tenantContext)) throw safeError("admin_view_read_only", 403, "Bookkeeping Access is required to refresh this Tax workspace.");
    if (!(await businessHasPaidEntitlement(businessId, { db }))) throw safeError("paid_entitlement_required", 403, "A paid subscription is required to refresh this Tax workspace.");
    const taxYear = optionalTaxYear(req.body?.year ?? req.body?.taxYear, new Date().getFullYear());
    if (req.body?.overviewOnly === true) {
      const classification = await getTaxHistoryClassificationStatus({ db, businessId, taxYear });
      if (!['completed', 'review_required'].includes(classification?.status)) throw safeError('tax_classification_not_finished', 409, 'Classification must finish before building the overview.');
      const request = await enqueueTaxWorkspaceProjection({ supabase: db, businessId, taxYear, reason: 'classification_overview_recovery',
        requestKey: `tax-workspace:${businessId}:${taxYear}:classification-run:${classification.id}` });
      return sendTaxSuccess(res, { status: 'updating', workspaceRequestId: request.id, workspaceStatus: 'queued' });
    }
    const previousProjectionId = String(req.body?.previousProjectionId || "").trim();
    if (previousProjectionId) {
      if (!isValidUuid(previousProjectionId)) throw safeError("invalid_projection_id", 422, "A valid previous projection ID is required.");
      // Recovery rebuilds the current classifications directly. It must not
      // wait for bookkeeping outbox replay or reuse a completed source-event key.
      const request = await enqueueTaxWorkspaceProjection({ supabase: db, businessId, taxYear, reason: "grouped_preview_stale" });
      return sendTaxSuccess(res, { status: "updating", workspaceRequestId: request.id, workspaceStatus: "queued" });
    }
    const historyImport = await enqueueTaxHistoryImport({ db, businessId, taxYear });
    if (historyImport.queued) return sendTaxSuccess(res, { status: "updating", historyImportQueued: true, workspaceStatus: "queued" });
    await refreshUnresolvedTaxPurchaseEvidence({ supabase: db, businessId, taxYear });
    const sourceRevision = await computeTaxClassificationSourceFingerprint({ supabase: db, businessId, taxYear });
    const queued = await synchronizeTaxDataChange({
      supabase: db,
      businessId,
      taxYear,
      changeType: TAX_CHANGE_TYPES.QBO_TRANSACTION_UPDATED,
      metadata: { source: "tax_workspace_manual_refresh", sourceRevision },
    });
    return sendTaxSuccess(res, { status: "updating", sourceRevision, ...queued });
  } catch (error) {
    return sendTaxError(res, workspaceReadError(error), "tax_workspace_refresh_failed");
  }
});

router.get("/workspace", async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  const routeStartedAt = Date.now();
  const stageTimings = {};
  const requestController = new AbortController();
  const abortRequest = () => requestController.abort();
  req.once("aborted", abortRequest);
  try {
    const db = req.app?.locals?.supabase || defaultSupabase;
    const businessId = validateBusinessIdInput(req);
    assertNoConflictingBusinessIdentity(req, businessId);
    const access = await assertTaxBusinessAccess({ req, businessId, supabase: db });
    if (String(access.businessId) !== String(businessId)) throw safeError("tax_workspace_scope_conflict", 403, "Tax workspace scope does not match the authenticated business.");
    if (!(await businessHasPaidEntitlement(businessId, { db }))) throw safeError("paid_entitlement_required", 403, "A paid subscription is required to view this Tax workspace.");
    const taxYear = optionalTaxYear(req.query.year ?? req.query.taxYear, new Date().getFullYear());
    const projectionVersion = String(req.query.projectionVersion || TAX_WORKSPACE_LEGACY_PROJECTION_VERSION);
    if (![TAX_WORKSPACE_LEGACY_PROJECTION_VERSION, TAX_WORKSPACE_PROJECTION_VERSION].includes(projectionVersion)) throw safeError("tax_workspace_version_unsupported", 422, "That Tax workspace version is not supported.");
    const projectionReadStartedAt = Date.now();
    const recordPromise = getLatestTaxWorkspaceProjection({ supabase: db, businessId, taxYear, projectionVersion })
      .finally(() => { stageTimings.projection = Date.now() - projectionReadStartedAt; });
    const [savedRecord, refreshState, historyImport, sharedImport, classification] = await Promise.all([
      recordPromise,
      getTaxWorkspaceRefreshState({ supabase: db, businessId, taxYear }),
      getTaxHistoryImportStatus({ db, businessId, taxYear, details: true }),
      getTransactionImportProgress({ db, businessId, taxYear, area: 'tax' }),
      getTaxHistoryClassificationStatus({ db, businessId, taxYear }),
    ]);
    const historyImportStatus = historyImport?.status || null;
    const manualActive = ['pending', 'processing'].includes(historyImportStatus);
    const preparingTax = refreshState === 'refreshing';
    const classificationIsNewer = classification && (!historyImport?.created_at
      || Date.parse(classification.created_at) >= Date.parse(historyImport.created_at));
    const classificationFailed = ['failed', 'dead_letter'].includes(classification?.status) && classificationIsNewer;
    const historyFailureIsCurrent = historyImportStatus === 'failed' && !(classificationIsNewer
      && ['queued', 'running', 'completed', 'review_required'].includes(classification.status));
    let importProgress = sharedImport.active ? sharedImport : manualActive
      ? { active: true, status: 'running', stage: historyImport?.stage === 'classification_handoff' ? 'tax_classification' : 'transactions', completed: 0, total: null }
      : classificationFailed ? { active: false, status: 'failed', stage: 'tax_classification', errorCode: classification.last_error_code || 'tax_classification_failed' }
        : preparingTax ? { active: true, status: 'running', stage: ['queued', 'running'].includes(classification?.status) ? 'tax_classification' : 'tax_overview', completed: 0, total: null }
          : historyFailureIsCurrent ? { active: false, status: 'failed', stage: historyImport?.failure_stage || historyImport?.stage || 'transactions', errorCode: historyImport?.error_code || null }
          : historyImportStatus === 'completed' ? { active: false, status: 'complete', stage: 'complete' } : sharedImport;
    if (importProgress.active && importProgress.stage === 'tax_classification') {
      if (['queued', 'running'].includes(classification?.status)) {
        const total = Math.max(0, Number(classification.total_eligible) || 0);
        importProgress = { ...importProgress, jobId: classification.id, unit: 'transactions',
          completed: Math.min(total, Math.max(0, Number(classification.processed_count) || 0)), total: total || null,
          startedAt: classification.started_at || classification.created_at,
          updatedAt: classification.updated_at || classification.heartbeat_at,
          attempt: Number(classification.attempt_count) || 0, failedCount: Number(classification.failed_count) || 0,
          queued: classification.status === 'queued' };
      } else if (classification && ['completed', 'review_required'].includes(classification.status)) {
        importProgress = { ...importProgress, stage: 'tax_overview', startedAt: classification.started_at || classification.created_at };
      }
    }
    if (!savedRecord && !importProgress.active && ['completed', 'review_required'].includes(classification?.status)) {
      importProgress = { active: false, status: 'failed', stage: 'tax_overview', errorCode: 'tax_overview_missing' };
    }
    const record = savedRecord || emptyTaxWorkspaceRecord({ businessId, taxYear, projectionVersion });
    const projection = !record.empty_bootstrap && projectionVersion === TAX_WORKSPACE_PROJECTION_VERSION
      ? await reconcileTaxWorkspaceProjection({
        supabase: db, record, businessId, taxYear, signal: requestController.signal,
        requestId: req.id || req.headers?.["x-request-id"],
        onStage: (name, durationMs) => { stageTimings[name] = durationMs; },
      })
      : record.projection_data;
    const response = {
      state: importProgress.active ? 'refreshing' : refreshState,
      importProgress,
      historyImportStatus,
      projectionId: record.id,
      projectionVersion: record.projection_version,
      formulaVersion: record.formula_version,
      sourceFingerprint: projection.sourceFingerprint || record.source_fingerprint,
      generatedAt: projection.generatedAt || record.generated_at,
      projection: publicTaxWorkspaceProjection(projection),
    };
    const serializationStartedAt = Date.now();
    JSON.stringify(response);
    stageTimings.serialization = Date.now() - serializationStartedAt;
    stageTimings.total = Date.now() - routeStartedAt;
    res.set("Server-Timing", Object.entries(stageTimings).map(([name, duration]) => `${name};dur=${duration}`).join(", "));
    console.info("[tax-workspace-identity]", JSON.stringify({
      requestId: taxDiagnosticIdentity(req.id || req.headers?.["x-request-id"]),
      route: "GET /api/tax/workspace",
      stage: "workspace_response",
      elapsedMs: stageTimings.total,
      businessId: taxDiagnosticIdentity(businessId),
      taxYear,
      projectionId: taxDiagnosticIdentity(record.id),
      storedSourceFingerprintHash: taxDiagnosticFingerprint(record.source_fingerprint),
      returnedSourceFingerprintHash: taxDiagnosticFingerprint(response.sourceFingerprint),
      workspacePublicationState: refreshState,
    }));
    return sendTaxSuccess(res, response);
  } catch (error) {
    stageTimings.total = Date.now() - routeStartedAt;
    stageTimings.serialization ??= 0;
    res.set("Server-Timing", workspaceServerTiming(stageTimings));
    logWorkspaceReadFailure(req, error, stageTimings);
    return sendTaxError(res, workspaceReadError(error), "tax_workspace_read_failed");
  } finally {
    req.removeListener("aborted", abortRequest);
  }
});

function workspaceServerTiming(timings = {}) {
  return Object.entries(timings).map(([name, duration]) => `${name};dur=${Number(duration) || 0}`).join(", ");
}

function logWorkspaceReadFailure(req, error, stageTimings) {
  console.error("[tax-workspace-read] failed", {
    requestId: String(req?.id || req?.headers?.["x-request-id"] || "unknown").slice(0, 100),
    code: String(error?.code || error?.name || "unknown").slice(0, 80),
    status: Number(error?.status || error?.statusCode || 0) || null,
    statusText: String(error?.statusText || "").slice(0, 120) || null,
    message: String(error?.message || "").slice(0, 300) || null,
    details: String(error?.details || "").slice(0, 300) || null,
    hint: String(error?.hint || "").slice(0, 300) || null,
    stack: String(error?.stack || "").slice(0, 4_000) || null,
    stages: stageTimings,
  });
}

router.get("/workspace/transactions", async (req, res) => {
  setTaxNoStore(res);
  try {
    const db = req.app?.locals?.supabase || defaultSupabase;
    const businessId = validateBusinessIdInput(req);
    assertNoConflictingBusinessIdentity(req, businessId);
    const access = await assertTaxBusinessAccess({ req, businessId, supabase: db });
    if (String(access.businessId) !== String(businessId)) throw safeError("tax_workspace_scope_conflict", 403, "Tax workspace scope does not match the authenticated business.");
    if (!(await businessHasPaidEntitlement(businessId, { db }))) throw safeError("paid_entitlement_required", 403, "A paid subscription is required to view this Tax workspace.");
    const taxYear = optionalTaxYear(req.query.year ?? req.query.taxYear, new Date().getFullYear());
    const projectionVersion = String(req.query.projectionVersion || "");
    if (projectionVersion !== TAX_WORKSPACE_PROJECTION_VERSION) throw safeError("tax_workspace_version_required", 422, `projectionVersion must be ${TAX_WORKSPACE_PROJECTION_VERSION}.`);
    const savedRecord = await getLatestTaxWorkspaceProjection({ supabase: db, businessId, taxYear, projectionVersion });
    const record = savedRecord || emptyTaxWorkspaceRecord({ businessId, taxYear, projectionVersion });
    const data = await listProjectionEvaluatedTransactions({
      supabase: db,
      businessId,
      taxYear,
      evaluatedIdentities: record.projection_data?.identityEvidence?.evaluated,
      prefetch: req.query.prefetch === "true",
      pagination: normalizeDeductionPagination(req.query || {}),
    });
    return sendTaxSuccess(res, { ...data, population: { ...data.population, projectionId: record.id } });
  } catch (error) {
    return sendTaxError(res, workspaceReadError(error), "tax_workspace_transactions_failed");
  }
});

router.get("/workspace/matrix-cell", async (req, res) => {
  setTaxNoStore(res);
  try {
    const db = req.app?.locals?.supabase || defaultSupabase;
    const businessId = validateBusinessIdInput(req);
    assertNoConflictingBusinessIdentity(req, businessId);
    const access = await assertTaxBusinessAccess({ req, businessId, supabase: db });
    if (String(access.businessId) !== String(businessId)) throw safeError("tax_workspace_scope_conflict", 403, "Tax workspace scope does not match the authenticated business.");
    if (!(await businessHasPaidEntitlement(businessId, { db }))) throw safeError("paid_entitlement_required", 403, "A paid subscription is required to view this Tax workspace.");
    const taxYear = optionalTaxYear(req.query.year ?? req.query.taxYear, new Date().getFullYear());
    const projectionVersion = String(req.query.projectionVersion || "");
    const projectionId = String(req.query.projectionId || "");
    const categoryKey = String(req.query.categoryKey || "");
    const month = String(req.query.month || "");
    const authority = String(req.query.authority || "");
    if (projectionVersion !== TAX_WORKSPACE_PROJECTION_VERSION) throw safeError("tax_workspace_version_required", 422, `projectionVersion must be ${TAX_WORKSPACE_PROJECTION_VERSION}.`);
    if (!projectionId || !categoryKey || !new RegExp(`^${taxYear}-\\d{2}$`).test(month) || !["reviewed", "standard_rule", "needs_input"].includes(authority)) {
      throw safeError("tax_workspace_matrix_cell_scope_invalid", 422, "A valid projection, category, month, and treatment partition are required.");
    }
    const record = await getLatestTaxWorkspaceProjection({ supabase: db, businessId, taxYear, projectionVersion });
    if (!record || String(record.id) !== projectionId) throw safeError("tax_workspace_projection_changed", 409, "The Tax workspace changed. Refresh and try again.");
    const requestController = new AbortController();
    const abortRequest = () => requestController.abort();
    req.once("aborted", abortRequest);
    let projection;
    try {
      projection = await reconcileTaxWorkspaceProjection({
        supabase: db, record, businessId, taxYear, signal: requestController.signal,
        requestId: req.id || req.headers?.["x-request-id"],
      });
    } finally {
      req.removeListener("aborted", abortRequest);
    }
    const evidence = projection.identityEvidence || {};
    const treatmentKey = authority === "standard_rule" ? "estimated" : authority;
    const categoryIds = new Set(evidence.categories?.[categoryKey] || []);
    const monthIds = new Set(evidence.months?.[month] || []);
    const treatmentIds = new Set(evidence.treatments?.[treatmentKey] || []);
    const identities = [...categoryIds].filter((id) => monthIds.has(id) && treatmentIds.has(id));
    const projectedMonth = projection.matrix?.find((row) => row.categoryKey === categoryKey)?.months?.[month];
    const expectedCount = Number(projectedMonth?.[`${treatmentKey === "needs_input" ? "needsInput" : treatmentKey}TransactionCount`] || 0);
    if (!projectedMonth || identities.length !== expectedCount || new Set(identities).size !== identities.length) {
      throw safeError("tax_workspace_matrix_cell_membership_invalid", 409, "The Tax workspace cell population is unavailable.");
    }
    const data = await listProjectionEvaluatedTransactions({
      supabase: db,
      businessId,
      taxYear,
      evaluatedIdentities: identities,
      pagination: { limit: Math.max(1, identities.length), offset: 0 },
    });
    return sendTaxSuccess(res, {
      rows: data.rows.map((row) => {
        const safeRow = { ...row };
        delete safeRow.rule_version;
        delete safeRow.matched_rule_id;
        delete safeRow.matched_rule_code;
        return safeRow;
      }),
      pagination: data.pagination,
      scope: { projectionId, projectionVersion, categoryKey, month, authority, transactionCount: expectedCount },
    });
  } catch (error) {
    return sendTaxError(res, workspaceReadError(error), "tax_workspace_matrix_cell_failed");
  }
});

router.post("/workspace/backfill", async (req, res) => {
  setTaxNoStore(res);
  try {
    assertInternalSchedulerAccess(req);
    const db = req.app?.locals?.supabase || defaultSupabase;
    const businessId = validateBusinessIdInput(req);
    assertNoConflictingBusinessIdentity(req, businessId);
    const taxYear = optionalTaxYear(req.body?.year ?? req.body?.taxYear, new Date().getFullYear());
    const projectionVersion = String(req.body?.projectionVersion || "").trim();
    if (projectionVersion !== TAX_WORKSPACE_PROJECTION_VERSION) {
      throw safeError("tax_workspace_version_required", 422, `projectionVersion must be ${TAX_WORKSPACE_PROJECTION_VERSION}.`);
    }
    const requestId = String(req.get?.("Idempotency-Key") || req.headers?.["idempotency-key"] || "").trim();
    if (!requestId || requestId.length > 200) throw safeError("invalid_idempotency_key", 422, "A bounded idempotency key is required.");
    const request = await enqueueTaxWorkspaceProjection({ supabase: db, businessId, taxYear, reason: "controlled_backfill", requestKey: `tax-workspace-backfill:${projectionVersion}:${requestId}` });
    if (String(request?.business_id) !== String(businessId) || Number(request?.tax_year) !== Number(taxYear)) {
      throw safeError("idempotency_key_conflict", 409, "That idempotency key was already used for a different Tax workspace scope.");
    }
    if (request?.status === "completed" && request.projection_id) return sendTaxSuccess(res, { status: "complete", requestId: request.id, projectionId: request.projection_id, projectionVersion, idempotent: true });
    const result = await buildAndPersistTaxWorkspaceProjection({ supabase: db, businessId, taxYear });
    if (db.store) Object.assign(request, { status: "completed", projection_id: result.projectionId, completed_at: new Date().toISOString() });
    else {
      const { error } = await db.from("tax_workspace_projection_requests").update({ status: "completed", projection_id: result.projectionId, completed_at: new Date().toISOString(), updated_at: new Date().toISOString() }).eq("id", request.id);
      if (error) throw error;
    }
    return sendTaxSuccess(res, { status: "complete", requestId: request.id, projectionId: result.projectionId, projectionVersion: TAX_WORKSPACE_PROJECTION_VERSION, idempotent: false });
  } catch (error) {
    return sendTaxError(res, error, "tax_workspace_backfill_failed");
  }
});

function safeError(code, status, message, details) {
  return new TaxEngineError({ code, status, message, details });
}

function assertNoConflictingBusinessIdentity(req, canonicalBusinessId) {
  const supplied = [
    req?.params?.businessId,
    req?.params?.business_id,
    req?.query?.businessId,
    req?.query?.business_id,
    req?.body?.businessId,
    req?.body?.business_id,
    req?.headers?.["x-business-id"],
  ].filter(Boolean).map(String);
  if (supplied.some((value) => value !== String(canonicalBusinessId))) {
    throw safeError("tax_workspace_scope_conflict", 403, "Tax workspace scope does not match the authenticated business.");
  }
}

export default router;
