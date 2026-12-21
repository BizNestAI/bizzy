import { loadTaxWorkspaceTransactions } from "../../services/tax/taxWorkspaceTransactionLoader.js";
import { moduleSessionIdentity } from '../../services/modules/moduleSessionCache.js';
import { resolveModuleDataState, unsafeModuleError } from '../../services/modules/moduleDataState.js';
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { shouldUseDemoData } from "../../services/demo/demoClient.js";
import { buildMockTaxFixture } from "../../services/demo/mockTaxFixture.js";
import { buildMockDeductionsWorkspace, mockDeductionPreview } from "../../services/demo/mockDeductionsWorkspace.js";
import { categoryTreatmentForAnswer } from "../../services/tax/taxCategoryResolution.js";
import {
  resolveScopedDeductionsRequestStatus,
} from "../../components/Tax/Deductions/deductionsRequestState.js";
import {
  changeTaxTransactionCategory,
  confirmGroupedTaxDeductionDecision,
  createTaxVehicle,
  bulkUpdateTaxClassifications,
  confirmTaxClassification,
  excludeTaxClassification,
  exportTaxDeductions,
  getTaxDeductionDecisionRules,
  getTaxClassificationStatus,
  getTaxClassifications,
  getTaxDeductionCategoryDetail,
  getGroupedTaxDeductionDecisionOperation,
  getTaxDeductionTransactionDetail,
  getTaxDeductionTransactions,
  getTaxWorkspace,
  getCachedTaxWorkspace,
  getTaxWorkspaceMatrixCell,
  getTaxWorkspaceTransactions,
  getTaxPostedTransactions,
  overrideTaxClassification,
  prepareTaxClassifications,
  previewGroupedTaxDeductionDecision,
  previewTaxVehicleMileage,
  previewTaxVehicleCommand,
  applyTaxVehicleCommand,
  previewTaxClassificationBackfill,
  rejectTaxClassification,
  restoreTaxClassification,
  runTaxClassification,
  saveTaxDeductionDecisionRule,
  saveTaxVehicleMileage,
  scheduleTaxWorkspaceRefresh,
  sendTaxClassificationsToReview,
  setTaxProfileMemory,
  updateTaxDeductionDecisionRule,
} from "../../services/tax/taxApiClient.js";
import { createWorkspaceOperationTracker } from "./workspaceOperationTracker.js";
import { recoverTaxWorkspaceProjection } from "../../services/tax/taxWorkspaceRecovery.js";

export function useTaxDeductions({
  businessId,
  year = new Date().getFullYear(),
  asOfDate,
  filters = {},
  pagination = { limit: 50, offset: 0 },
  enabled = true,
} = {}) {
  const sessionIdentity = moduleSessionIdentity();
  const filterKey = useMemo(() => JSON.stringify(stableObject(filters)), [filters]);
  const paginationKey = useMemo(() => JSON.stringify(stableObject(pagination)), [pagination]);
  const initialWorkspace = enabled && !shouldUseDemoData() ? getCachedTaxWorkspace({ businessId, year }) : null;
  const initialCachedOverview = initialWorkspace?.projection ? overviewFromWorkspace(initialWorkspace.projection) : null;
  const [overview, setOverview] = useState(initialCachedOverview);
  const [workspaceSnapshot, setWorkspaceSnapshot] = useState(() => ({ projection: null, projectionId: null, projectionVersion: null, sourceFingerprint: null, ...initialWorkspace, scopeKey: `${sessionIdentity}:${businessId || ""}:${year || ""}:${asOfDate || ""}:${enabled ? "enabled" : "disabled"}` }));
  const workspaceSnapshotRef = useRef(workspaceSnapshot);
  const workspaceProjection = workspaceSnapshot.projection;
  const workspaceProjectionId = workspaceSnapshot.projectionId;
  const [transactions, setTransactions] = useState(null);
  const [allTransactions, setAllTransactions] = useState(null);
  const [allTransactionsLoading, setAllTransactionsLoading] = useState(false);
  const preloadedTransactionsScope = useRef(null);
  const [postedTransactions, setPostedTransactions] = useState(null);
  const [classificationCoverage, setClassificationCoverage] = useState(null);
  const [classificationJobStatus, setClassificationJobStatus] = useState(null);
  const [classificationRows, setClassificationRows] = useState(null);
  const [classificationReviewSummary, setClassificationReviewSummary] = useState(null);
  const [decisionRules, setDecisionRules] = useState([]);
  const [decisionRulesStatus, setDecisionRulesStatus] = useState("idle");
  const [decisionRulesError, setDecisionRulesError] = useState(null);
  const startsWithLiveRequest = enabled && Boolean(businessId) && !shouldUseDemoData();
  const [loading, setLoading] = useState(startsWithLiveRequest && !initialCachedOverview);
  const [refreshing, setRefreshing] = useState(false);
  const [rebuildPending, setRebuildPending] = useState(false);
  const [updateDelayed, setUpdateDelayed] = useState(false);
  const [lastRefreshedAt, setLastRefreshedAt] = useState(null);
  const [refreshError, setRefreshError] = useState(null);
  const [error, setError] = useState(null);
  const [resourceErrors, setResourceErrors] = useState({});
  const [requestStatus, setRequestStatus] = useState({
    scopeKey: `${sessionIdentity}:${businessId || ""}:${year || ""}:${asOfDate || ""}:${enabled ? "enabled" : "disabled"}`,
    overview: initialCachedOverview ? "success" : "idle",
    matrix: initialCachedOverview ? "success" : "idle",
    classification: initialCachedOverview ? "success" : "idle",
  });
  const seq = useRef(0);
  const overviewRef = useRef(initialCachedOverview);
  const pollInFlight = useRef(false);
  const refreshInFlight = useRef(null);
  const questionsRetryInFlight = useRef(null);
  const workspaceOperationTrackerRef = useRef(null);
  if (!workspaceOperationTrackerRef.current) {
    workspaceOperationTrackerRef.current = createWorkspaceOperationTracker(setRefreshing);
  }
  const isDemo = shouldUseDemoData();
  const scopeKey = `${sessionIdentity}:${businessId || ""}:${year || ""}:${asOfDate || ""}:${enabled ? "enabled" : "disabled"}`;
  const currentScopeRef = useRef(scopeKey);
  currentScopeRef.current = scopeKey;
  const requestEnabled = enabled && Boolean(businessId);
  const scopedRequestStatus = resolveScopedDeductionsRequestStatus({ requestStatus, scopeKey, enabled: requestEnabled });
  const shouldPollClassification = isActiveClassificationStatus(
    classificationJobStatus?.status || classificationCoverage?.jobStatus?.status || classificationCoverage?.classificationStatus
  );

  const reloadDecisionRules = useCallback(async ({ signal } = {}) => {
    if (!requestEnabled || isDemo) return;
    const requestedScope = scopeKey;
    setDecisionRulesStatus("loading");
    setDecisionRulesError(null);
    try {
      const rows = await getTaxDeductionDecisionRules({ businessId, year, refresh: true, signal });
      if (signal?.aborted || currentScopeRef.current !== requestedScope) return;
      setDecisionRules(rows);
      setDecisionRulesStatus("success");
    } catch (err) {
      if (signal?.aborted || currentScopeRef.current !== requestedScope) return;
      setDecisionRulesError(err);
      setDecisionRulesStatus("error");
    }
  }, [businessId, year, scopeKey, requestEnabled, isDemo]);

  useEffect(() => {
    const controller = new AbortController();
    reloadDecisionRules({ signal: controller.signal });
    return () => controller.abort();
  }, [reloadDecisionRules]);

  useEffect(() => {
    overviewRef.current = overview;
  }, [overview]);

  useEffect(() => {
    if (isDemo) return;
    seq.current += 1;
    const savedWorkspace = enabled ? getCachedTaxWorkspace({ businessId, year }) : null;
    const cached = savedWorkspace?.projection ? overviewFromWorkspace(savedWorkspace.projection) : null;
    overviewRef.current = cached;
    setOverview(cached);
    const emptyWorkspace = { projection: null, projectionId: null, projectionVersion: null, sourceFingerprint: null, ...savedWorkspace, scopeKey };
    workspaceSnapshotRef.current = emptyWorkspace;
    setWorkspaceSnapshot(emptyWorkspace);
    setTransactions(null);
    setAllTransactions(null);
    setAllTransactionsLoading(false);
    setPostedTransactions(null);
    setClassificationCoverage(null);
    setClassificationJobStatus(null);
    setClassificationRows(null);
    setClassificationReviewSummary(null);
    setDecisionRules([]);
    setRequestStatus({
      scopeKey,
      overview: cached ? "success" : enabled && businessId ? "loading" : "idle",
      matrix: cached ? "success" : enabled && businessId ? "loading" : "idle",
      classification: cached ? "success" : enabled && businessId ? "loading" : "idle",
    });
    setLoading(Boolean(enabled && businessId && !cached));
    setError(null);
    setRefreshError(null);
    setRebuildPending(false);
    setUpdateDelayed(false);
    refreshInFlight.current = null;
    workspaceOperationTrackerRef.current.reset();
  }, [scopeKey, isDemo, businessId, year, asOfDate, enabled]);

  useEffect(() => {
    workspaceOperationTrackerRef.current.activate();
    return () => workspaceOperationTrackerRef.current.dispose();
  }, []);

  const commitWorkspaceSnapshot = useCallback((value) => {
    if (value?.state !== "refreshing") setUpdateDelayed(false);
    const projection = value?.projection;
    const projectionId = value?.projectionId || null;
    if (!projection || !projectionId) return null;
    const nextWorkspace = {
      projection,
      projectionId,
      scopeKey,
      projectionVersion: value?.projectionVersion || projection?.projectionVersion || null,
      formulaVersion: value?.formulaVersion || projection?.formulaVersion || null,
      sourceFingerprint: value?.sourceFingerprint || projection?.sourceFingerprint || null,
      generatedAt: value?.generatedAt || projection?.generatedAt || null,
      historyImportStatus: value?.historyImportStatus || null,
      importProgress: value?.importProgress || null,
    };
    // The ref is committed before React can re-enable matrix interaction.
    workspaceSnapshotRef.current = nextWorkspace;
    setWorkspaceSnapshot(nextWorkspace);
    setOverview(overviewFromWorkspace(projection));
    setRequestStatus((current) => ({ ...current, scopeKey, overview: "success", matrix: "success", classification: "success" }));
    return nextWorkspace;
  }, [scopeKey]);

  const load = useCallback(async ({ signal, refresh = false } = {}) => {
    if (isDemo) {
      const fixture = buildMockTaxFixture({ year });
      const projection = buildMockDeductionsWorkspace(fixture.deductionTransactions.rows, year);
      fixture.deductions.projection = projection;
      fixture.deductions.totals.estimatedDeductibleAmount = projection.estimatedDeductibleAmount;
      const snapshot = { projection, projectionId: `mock-deductions-${year}`, sourceFingerprint: `mock-deductions-${year}`, scopeKey };
      workspaceSnapshotRef.current = snapshot;
      setWorkspaceSnapshot(snapshot);
      setOverview(fixture.deductions);
      setTransactions(fixture.deductionTransactions);
      setAllTransactions(fixture.deductionTransactions);
      setPostedTransactions(fixture.deductionTransactions);
      setClassificationCoverage(fixture.deductions?.coverage || null);
      setClassificationJobStatus(fixture.deductions?.coverage?.jobStatus || null);
      setClassificationRows(fixture.deductionTransactions);
      setClassificationReviewSummary(null);
      setDecisionRules([]);
      setRequestStatus({ scopeKey, overview: "success", matrix: "success", classification: "success" });
      setLoading(false);
      setError(null);
      setResourceErrors({});
      return { overview: fixture.deductions, transactions: fixture.deductionTransactions };
    }
    if (!enabled || !businessId) return null;
    const request = ++seq.current;
    const hasVerifiedWorkspace = Boolean(overviewRef.current);
    // A verified cached overview is useful immediately. Revalidation and detail
    // hydration must not hide it or replace its headline values with row-derived
    // placeholders.
    if (!overviewRef.current) setLoading(true);
    if (!refresh || !hasVerifiedWorkspace) {
      setRequestStatus({ scopeKey, overview: "loading", matrix: "loading", classification: "loading" });
    }
    setError(null);
    setResourceErrors(current => ({ allTransactions: current?.allTransactions || null }));
    try {
      const overviewPromise = settle(getTaxWorkspace({ businessId, year, refresh, signal }));
      const overviewResult = await overviewPromise;
      if (request === seq.current && currentScopeRef.current === scopeKey) {
        if (overviewResult.status === "fulfilled") {
          const workspace = overviewResult.value?.projection;
          commitWorkspaceSnapshot(overviewResult.value);
          setRebuildPending(overviewResult.value?.state === "refreshing");
          // Initial loads may expose a verified summary while optional details
          // settle. A refresh keeps the prior completed workspace intact until
          // its replacement matrix succeeds, preventing mixed generations.
          if (refresh) setLastRefreshedAt(workspace?.refreshedAt || workspace?.generatedAt || new Date().toISOString());
        } else {
          setRequestStatus((current) => ({ ...current, scopeKey, overview: "error" }));
          if (unsafeModuleError(overviewResult.reason)) {
            overviewRef.current = null;
            setOverview(null);
            setWorkspaceSnapshot({ projection: null, projectionId: null, scopeKey });
          }
          if (!overviewRef.current) setError(overviewResult.reason);
        }
        setLoading(false);
      }
      const primaryError = overviewResult.status === "rejected" ? overviewResult.reason : null;
      if (request === seq.current && currentScopeRef.current === scopeKey && hasVerifiedWorkspace) setRefreshError(primaryError);
      return {
        overview: overviewResult.status === "fulfilled" ? overviewFromWorkspace(overviewResult.value?.projection) : null,
        workspaceSnapshot: overviewResult.status === "fulfilled" ? workspaceSnapshotRef.current : null,
        transactions: null,
        allTransactions: null,
        postedTransactions: null,
        classificationCoverage: null,
        classificationRows: null,
        classificationReviewSummary: null,
        decisionRules: null,
      };
    } catch (err) {
      if (err?.code !== "request_aborted" && request === seq.current && currentScopeRef.current === scopeKey) setError(err);
      if (refresh && err?.code !== "request_aborted" && request === seq.current && currentScopeRef.current === scopeKey) setRefreshError(err);
      return null;
    } finally {
      if (request === seq.current && currentScopeRef.current === scopeKey) setLoading(false);
    }
  }, [businessId, year, enabled, isDemo, scopeKey, commitWorkspaceSnapshot]);

  const loadSecondaryDetails = useCallback(async ({ signal, refresh = false } = {}) => {
    if (isDemo || !enabled || !businessId) return null;
    const request = seq.current;
    const parsedFilters = filterKey ? JSON.parse(filterKey) : {};
    const parsedPagination = paginationKey ? JSON.parse(paginationKey) : {};
    const [transactionsResult, postedTransactionsResult, classificationRowsResult] = await Promise.allSettled([
      getTaxDeductionTransactions({
        businessId,
        year,
        asOfDate,
        filters: parsedFilters,
        limit: parsedPagination.limit,
        offset: parsedPagination.offset,
        refresh,
        signal,
      }),
      fetchAllPostedTransactions({ businessId, year, refresh, signal }),
      getTaxClassifications({ businessId, year, limit: 200, offset: 0, refresh, signal }),
    ]);
    if (request !== seq.current) return null;
    if (transactionsResult.status === "fulfilled") setTransactions(withTaxSnapshot(transactionsResult.value, request));
    if (postedTransactionsResult.status === "fulfilled") setPostedTransactions(withTaxSnapshot(postedTransactionsResult.value, request));
    if (classificationRowsResult.status === "fulfilled") setClassificationRows(withTaxSnapshot(classificationRowsResult.value, request));
    const errors = collectResourceErrors({
      transactions: transactionsResult,
      postedTransactions: postedTransactionsResult,
      classificationRows: classificationRowsResult,
    });
    if (Object.keys(errors).length) {
      setResourceErrors((current) => ({ ...current, ...errors }));
      setRefreshError(Object.values(errors)[0] || null);
    }
    return {
      transactions: valueOrNull(transactionsResult),
      postedTransactions: valueOrNull(postedTransactionsResult),
      classificationRows: valueOrNull(classificationRowsResult),
    };
  }, [businessId, year, asOfDate, filterKey, paginationKey, enabled, isDemo]);

  const retryQuestions = useCallback(({ signal } = {}) => {
    if (questionsRetryInFlight.current?.scopeKey === scopeKey) return questionsRetryInFlight.current.promise;
    if (isDemo || !enabled || !businessId) return Promise.resolve(null);
    const request = seq.current;
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
    const pending = { scopeKey, controller, promise: null };
    const isCurrent = () => currentScopeRef.current === scopeKey && !controller.signal.aborted;
    setAllTransactionsLoading(true);
    setResourceErrors(current => ({ ...current, allTransactions: null }));
    pending.promise = loadTaxWorkspaceTransactions({
      readPage: getTaxWorkspaceTransactions, businessId, year, refresh: true, signal: controller.signal,
      onProgress: value => {
        if (isCurrent() && request === seq.current) setAllTransactions(withTaxSnapshot(value, request));
      },
    }).then(value => {
      if (!isCurrent()) return null;
      if (request !== seq.current) throw Object.assign(new Error('The Tax workspace changed while transactions were loading. Retry loading transactions.'), { code: 'tax_workspace_details_changed' });
      return value;
    }).catch(detailsError => {
      if (isCurrent() && detailsError?.code !== 'request_aborted') {
        setResourceErrors(current => ({ ...current, allTransactions: detailsError }));
      }
      return null;
    }).finally(() => {
      signal?.removeEventListener('abort', abort);
      if (questionsRetryInFlight.current === pending) {
        questionsRetryInFlight.current = null;
        if (currentScopeRef.current === scopeKey) setAllTransactionsLoading(false);
      }
    });
    questionsRetryInFlight.current = pending;
    return pending.promise;
  }, [businessId, enabled, isDemo, scopeKey, year]);

  useEffect(() => () => {
    if (preloadedTransactionsScope.current === scopeKey) preloadedTransactionsScope.current = null;
    const pending = questionsRetryInFlight.current;
    if (pending?.scopeKey === scopeKey) {
      pending.controller.abort();
      questionsRetryInFlight.current = null;
    }
  }, [scopeKey]);

  useEffect(() => {
    const controller = new AbortController();
    const hasSavedOverview = Boolean(overviewRef.current);
    const operationOwner = hasSavedOverview
      ? workspaceOperationTrackerRef.current.acquire("workspace-revalidation")
      : null;
    // The verified overview and every optional detail population start together.
    // No transaction-row request is allowed to gate first overview paint.
    Promise.resolve(load({ signal: controller.signal, refresh: hasSavedOverview })).finally(() => {
      if (operationOwner) workspaceOperationTrackerRef.current.release(operationOwner);
    });
    return () => controller.abort();
  }, [asOfDate, businessId, load, year]);

  // Preload after the summary is available, once per tenant/year/session. A
  // failure waits for an explicit retry instead of restarting on every render.
  useEffect(() => {
    if (!workspaceProjectionId || !requestEnabled || isDemo || preloadedTransactionsScope.current === scopeKey) return;
    preloadedTransactionsScope.current = scopeKey;
    void retryQuestions();
  }, [workspaceProjectionId, requestEnabled, isDemo, scopeKey, retryQuestions]);

  useEffect(() => {
    if (isDemo || !enabled || !businessId || !shouldPollClassification) return undefined;
    let cancelled = false;
    let timer = null;
    let delayMs = Math.max(1000, Number(classificationJobStatus?.pollAfterMs || classificationCoverage?.jobStatus?.pollAfterMs || 2000));
    const poll = async () => {
      if (cancelled) return;
      if (pollInFlight.current) {
        timer = setTimeout(poll, delayMs);
        return;
      }
      pollInFlight.current = true;
      try {
        const status = await getTaxClassificationStatus({ businessId, year });
        if (cancelled) return;
        setClassificationJobStatus(status || null);
        setClassificationCoverage((current) => ({
          ...(current || {}),
          jobStatus: status || null,
          classificationStatus: mapJobStatusToLifecycle(status?.status, current?.classificationStatus),
          processingCount: status?.status === "processing" ? Number(status.remaining || 0) : 0,
          remainingCount: Number(status?.remaining || 0),
          failedCount: Number(status?.failed ?? current?.failedCount ?? 0),
          lastRunAt: status?.completedAt || status?.failedAt || status?.heartbeatAt || status?.queuedAt || current?.lastRunAt || null,
        }));
        if (isTerminalJobStatus(status?.status)) {
          await load({ refresh: true });
          await loadSecondaryDetails({ refresh: true });
          return;
        }
        delayMs = Math.min(8000, Math.max(delayMs + 1000, Number(status?.pollAfterMs || 2000)));
      } catch {
        delayMs = Math.min(10000, delayMs + 2000);
      } finally {
        pollInFlight.current = false;
      }
      if (!cancelled) timer = setTimeout(poll, delayMs);
    };
    timer = setTimeout(poll, delayMs);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [businessId, classificationCoverage?.jobStatus?.pollAfterMs, classificationJobStatus?.pollAfterMs, enabled, isDemo, load, loadSecondaryDetails, shouldPollClassification, year]);

  useEffect(() => {
    if (isDemo || !enabled || !businessId || !rebuildPending) return undefined;
    let cancelled = false;
    let timer = null;
    const startedAt = Date.now();
    const revision = seq.current;
    const poll = async () => {
      try {
        const value = await getTaxWorkspace({ businessId, year, refresh: true });
        if (cancelled || revision !== seq.current) return;
        commitWorkspaceSnapshot(value);
        const pending = value?.state === "refreshing";
        setRebuildPending(pending);
        setRefreshError(null);
        if (!pending) return;
        // A queued/running rebuild is not a failed request. Keep checking it,
        // with less traffic once it has taken longer than usual.
        const delayed = Date.now() - startedAt >= 60_000;
        setUpdateDelayed(delayed);
        timer = setTimeout(poll, delayed ? 10_000 : 2_000);
      } catch (error) {
        if (cancelled || revision !== seq.current) return;
        setRebuildPending(false);
        setUpdateDelayed(false);
        setRefreshError(error);
      }
    };
    timer = setTimeout(poll, 2_000);
    return () => { cancelled = true; if (timer) clearTimeout(timer); };
  }, [businessId, commitWorkspaceSnapshot, enabled, isDemo, rebuildPending, year]);

  const reconcileGroupedDecisionWorkspace = useCallback(async (result, { signal } = {}) => {
    if (result?.authoritativeWorkspace) {
      const committed = commitWorkspaceSnapshot(result.authoritativeWorkspace);
      if (!committed) {
        throw Object.assign(new Error("The authoritative Tax workspace response was incomplete."), {
          code: "tax_workspace_authoritative_projection_invalid",
        });
      }
      // A committed answer supersedes any older refresh or pending poll result.
      seq.current += 1;
      setRebuildPending(false);
      setUpdateDelayed(false);
      setRefreshError(null);
      setError(null);
      setLoading(false);
      setLastRefreshedAt(committed.generatedAt || new Date().toISOString());
      return { overview: overviewFromWorkspace(committed.projection), workspaceSnapshot: committed };
    }
    // Completed operation recovery and mixed-version deployments do one final
    // authoritative read through the same commit path.
    return load({ signal, refresh: true });
  }, [commitWorkspaceSnapshot, load]);

  const scopeMatches = isDemo || workspaceSnapshot.scopeKey === scopeKey;
  const moduleState = resolveModuleDataState({ hasData: scopeMatches && Boolean(overview), fetching: refreshing || loading || rebuildPending, error: error || refreshError, scopeMatches });
  return {
    moduleState,
    overview: scopeMatches ? overview : null,
    workspaceProjection: scopeMatches ? workspaceProjection : null,
    historyImportStatus: scopeMatches ? workspaceSnapshot.historyImportStatus : null,
    importProgress: scopeMatches ? workspaceSnapshot.importProgress : null,
    workspaceProjectionId: scopeMatches ? workspaceProjectionId : null,
    workspaceSourceFingerprint: scopeMatches ? workspaceSnapshot.sourceFingerprint : null,
    transactions: scopeMatches ? transactions : null,
    allTransactions: scopeMatches ? allTransactions : null,
    allTransactionsLoading: scopeMatches && allTransactionsLoading,
    postedTransactions: scopeMatches ? postedTransactions : null,
    classificationCoverage: scopeMatches ? classificationCoverage : null,
    classificationJobStatus: scopeMatches ? classificationJobStatus : null,
    classificationRows: scopeMatches ? classificationRows : null,
    classificationReviewSummary: scopeMatches ? classificationReviewSummary : null,
    decisionRules: scopeMatches ? decisionRules : [],
    decisionRulesStatus,
    decisionRulesError,
    reloadDecisionRules,
    loading: !scopeMatches || loading,
    error: scopeMatches ? error : null,
    resourceErrors,
    sectionStatus: {
      overview: scopedRequestStatus.overview,
      matrix: scopedRequestStatus.matrix,
      classification: scopedRequestStatus.classification,
    },
    refreshing,
    rebuildPending,
    updateDelayed: scopeMatches && rebuildPending && updateDelayed,
    refreshError: scopeMatches ? refreshError : null,
    lastRefreshedAt,
    isDemo,
    refetch: load,
    retryTransactionDetails: (options = {}) => loadSecondaryDetails({ ...options, refresh: true }),
    retryQuestions,
    getMatrixCellDetail: (scope, options = {}) => {
      const projectionId = options.projectionId || workspaceSnapshotRef.current.projectionId;
      return getTaxWorkspaceMatrixCell({ businessId, year, ...scope, projectionId, ...options });
    },
    refreshWorkspaceSnapshot: async (options = {}) => {
      if (!options.rebuildAfterProjectionId) return load({ ...options, refresh: true });
      const owner = workspaceOperationTrackerRef.current.acquire("stale-question-recovery");
      try {
        const value = await recoverTaxWorkspaceProjection({
          previousProjectionId: options.rebuildAfterProjectionId,
          signal: options.signal,
          readWorkspace: ({ signal }) => getTaxWorkspace({ businessId, year, refresh: true, signal }),
          requestRebuild: ({ signal, previousProjectionId }) => scheduleTaxWorkspaceRefresh({ businessId, year, signal, previousProjectionId }),
        });
        if (options.signal?.aborted || currentScopeRef.current !== scopeKey) return null;
        const snapshot = commitWorkspaceSnapshot(value);
        setRebuildPending(value?.state === "refreshing");
        return { workspaceSnapshot: snapshot };
      } finally {
        workspaceOperationTrackerRef.current.release(owner);
      }
    },
    isCurrentWorkspaceProjection: (projectionId) => String(workspaceSnapshotRef.current.projectionId || "") === String(projectionId || ""),
    refresh: (options = {}) => {
      if (isDemo) return load(options);
      if (refreshInFlight.current) return refreshInFlight.current;
      const operationOwner = workspaceOperationTrackerRef.current.acquire("manual-workspace-refresh");
      setRefreshError(null);
      const operation = scheduleTaxWorkspaceRefresh({ businessId, year, overviewOnly: options.overviewOnly === true, signal: options.signal })
        .then(() => { setRebuildPending(true); return load({ ...options, refresh: true }); })
        .catch((err) => {
          setRefreshError(err);
          throw err;
        })
        .finally(() => {
          if (refreshInFlight.current === operation) refreshInFlight.current = null;
          workspaceOperationTrackerRef.current.release(operationOwner);
        });
      refreshInFlight.current = operation;
      return operation;
    },
    getTransactionDetail: (transactionId, options = {}) =>
      getTaxDeductionTransactionDetail({ businessId, year, transactionId, ...options }),
    getCategoryDetail: (taxCategory, options = {}) =>
      getTaxDeductionCategoryDetail({ businessId, year, asOfDate, taxCategory, ...options }),
    confirmClassification: async (transactionId, options = {}) => {
      const result = await confirmTaxClassification({ businessId, year, transactionId, ...options });
      await load();
      return result;
    },
    rejectClassification: async (transactionId, options = {}) => {
      const result = await rejectTaxClassification({ businessId, year, transactionId, ...options });
      await load();
      return result;
    },
    overrideClassification: async (transactionId, changes = {}, options = {}) => {
      const result = await overrideTaxClassification({ businessId, year, transactionId, changes, ...options });
      await load();
      return result;
    },
    saveDeductionDecisionRule: async ({ transactionId, changes = {}, decisionType, ...options } = {}) => {
      const result = await saveTaxDeductionDecisionRule({ businessId, year, transactionId, changes, decisionType, ...options });
      await Promise.all([load(), reloadDecisionRules()]);
      return result;
    },
    // A deduction default can intentionally cover more than one QBO GL account
    // (for example Electric, Internet, and Water/Sewer under Utilities). Keep
    // the persisted rules GL-scoped so the rule engine remains precise, but
    // reload once after the grouped setup flow completes.
    saveDeductionDecisionRules: async ({ rules = [], ...options } = {}) => {
      const requestedRules = Array.isArray(rules)
        ? rules.filter((rule) => rule?.transactionId)
        : [];
      const attempts = await Promise.allSettled(requestedRules.map((rule) => saveTaxDeductionDecisionRule({
        businessId,
        year,
        transactionId: rule.transactionId,
        changes: rule.changes || {},
        decisionType: rule.decisionType,
        ...options,
      })));
      await Promise.all([load(), reloadDecisionRules()]);
      const saved = attempts
        .filter((attempt) => attempt.status === "fulfilled")
        .map((attempt) => attempt.value);
      const failed = attempts
        .filter((attempt) => attempt.status === "rejected")
        .map((attempt) => attempt.reason);
      return { requested: requestedRules.length, saved, failed };
    },
    updateDeductionDecisionRule: async ({ ruleId, changes = {}, decisionType, ...options } = {}) => {
      const result = await updateTaxDeductionDecisionRule({ businessId, year, ruleId, changes, decisionType, ...options });
      await Promise.all([load(), reloadDecisionRules()]);
      return result;
    },
    excludeClassification: async (transactionId, options = {}) => {
      const result = await excludeTaxClassification({ businessId, year, transactionId, ...options });
      await load();
      return result;
    },
    restoreClassification: async (transactionId, options = {}) => {
      const result = await restoreTaxClassification({ businessId, year, transactionId, ...options });
      await load();
      return result;
    },
    changeTransactionCategory: async (transactionId, changes) => {
      const owner = workspaceOperationTrackerRef.current.acquire('transaction-category-reconciliation');
      try {
        const result = await changeTaxTransactionCategory({ businessId, year, transactionId, changes });
        applyGroupedDecisionResult({ result: { classifications: [result.classification] }, setTransactions, setAllTransactions, setClassificationRows, setDecisionRules });
        await reconcileGroupedDecisionWorkspace(result);
        return result;
      } finally { workspaceOperationTrackerRef.current.release(owner); }
    },
    assignTaxClassification: async (transactionId, changes = {}, options = {}) => {
      if (isDemo) {
        const updatePage = (page) => updateDemoDeductionPage(page, transactionId, changes);
        setTransactions(updatePage);
        setAllTransactions(updatePage);
        setPostedTransactions(updatePage);
        return { classification: buildDemoClassificationResult(transactionId, changes) };
      }
      await runTaxClassification({ businessId, year, transactionIds: [transactionId], force: false, ...options });
      const result = await overrideTaxClassification({
        businessId,
        year,
        transactionId,
        changes: {
          ...changes,
          reason: changes.reason || "Assigned from Deductions review.",
        },
        ...options,
      });
      await load();
      return result;
    },
    bulkUpdateClassifications: async (transactionIds, changes = {}, options = {}) => {
      const result = await bulkUpdateTaxClassifications({ businessId, year, transactionIds, changes, ...options });
      if (options.skipReload !== true) await load();
      return result;
    },
    previewGroupedDeductionDecision: ({ groupId, projectionId = workspaceSnapshotRef.current.projectionId, sourceFingerprint = workspaceSnapshotRef.current.sourceFingerprint, signal } = {}) => isDemo
      ? Promise.resolve(mockDeductionPreview(workspaceSnapshotRef.current.projection.questionGroups.find(group => group.id === groupId)))
      : previewGroupedTaxDeductionDecision({
      businessId,
      year,
      groupId,
      projectionId,
      sourceFingerprint,
      signal,
    }),
    confirmGroupedDeductionDecision: async ({ previewId, idempotencyKey, answer, taxCategory, businessPurposeConfirmed, rentUse, currentYearConfirmed, vehicleMethod, actualExpenseUse, businessUsePercent, personalExceptionIds, vehicleId, expectedActiveElectionId, eligibility, vehicleScope, signal } = {}) => {
      if (isDemo) {
        const group = workspaceSnapshotRef.current.projection.questionGroups.find(item => `mock-preview:${item.id}` === previewId);
        if (!group) throw new Error("This demo question has already been resolved.");
        const ids = new Set(group.pendingRows.map(row => row.transactionId));
        const rows = allTransactions.rows.map(row => {
          if (!ids.has(row.transactionId)) return row;
          const personal = answer === "not_business" || answer === "all_personal" || (personalExceptionIds || []).includes(row.transactionId);
          const treatment = categoryTreatmentForAnswer({ taxCategory, businessPurposeConfirmed, rentUse, currentYearConfirmed }, "category_confirmation");
          const percent = personal ? 0 : Number(treatment.deductiblePercent ?? 0);
          return { ...row, taxCategory: personal ? "personal" : taxCategory || "tools", deductiblePercent: percent,
            deductibleAmount: Math.round(row.absoluteAmount * percent) / 100,
            deductibilityStatus: personal ? "nondeductible" : treatment.deductibilityStatus,
            classificationStatus: "user_confirmed", requiresReview: false };
        });
        const page = { rows, count: rows.length };
        setTransactions(page); setAllTransactions(page); setPostedTransactions(page); setClassificationRows(page);
        const projection = buildMockDeductionsWorkspace(rows, year);
        const snapshot = { ...workspaceSnapshotRef.current, projection };
        workspaceSnapshotRef.current = snapshot; setWorkspaceSnapshot(snapshot);
        setOverview(current => ({ ...current, projection, totals: { ...current.totals, estimatedDeductibleAmount: projection.estimatedDeductibleAmount } }));
        return { appliedCount: ids.size, workspaceRefresh: { status: "updated" } };
      }
      const operationOwner = workspaceOperationTrackerRef.current.acquire("grouped-decision-reconciliation");
      try {
        const result = await confirmGroupedTaxDeductionDecision({ businessId, year, previewId, idempotencyKey, answer, taxCategory, businessPurposeConfirmed, rentUse, currentYearConfirmed, vehicleMethod, actualExpenseUse, businessUsePercent, personalExceptionIds, vehicleId, expectedActiveElectionId, eligibility, vehicleScope, signal });
        applyGroupedDecisionResult({ result, setTransactions, setAllTransactions, setClassificationRows, setDecisionRules });
        const refreshed = await reconcileGroupedDecisionWorkspace(result, { signal });
        return { ...result, workspaceRefresh: { status: refreshed?.overview ? "updated" : "stale" } };
      } finally {
        workspaceOperationTrackerRef.current.release(operationOwner);
      }
    },
    createVehicle: async (input = {}) => {
      const result = await createTaxVehicle({ businessId, year, ...input });
      await load();
      return result;
    },
    previewVehicleCommand: (input = {}) => previewTaxVehicleCommand({ businessId, year, projectionId: workspaceSnapshotRef.current.projectionId, sourceFingerprint: workspaceSnapshotRef.current.sourceFingerprint, ...input }),
    applyVehicleCommand: async (input = {}) => {
      const owner = workspaceOperationTrackerRef.current.acquire("vehicle-command-reconciliation");
      let committed = false;
      try {
        const result = await applyTaxVehicleCommand({ businessId, year, ...input });
        committed = true;
        await reconcileGroupedDecisionWorkspace(result);
        return result;
      } catch (error) {
        if (committed) error.outcomeUnknown = true;
        throw error;
      } finally { workspaceOperationTrackerRef.current.release(owner); }
    },
    previewVehicleMileage: (input = {}) => previewTaxVehicleMileage({ businessId, year, ...input }),
    saveVehicleMileage: async (input = {}) => {
      const result = await saveTaxVehicleMileage({ businessId, year, ...input });
      const refreshed = await load({ refresh: true });
      if (!refreshed?.workspaceSnapshot) throw Object.assign(new Error("Mileage was saved, but deductions could not be refreshed. Refresh to check the saved amount."), { saved: true });
      return result;
    },
    getGroupedDeductionDecisionOperation: async ({ idempotencyKey, signal } = {}) => {
      const operation = await getGroupedTaxDeductionDecisionOperation({ businessId, year, idempotencyKey, signal });
      if (operation?.status === "completed" && operation?.result) {
        const operationOwner = workspaceOperationTrackerRef.current.acquire("grouped-decision-outcome-reconciliation");
        try {
          applyGroupedDecisionResult({
            result: operation.result,
            setTransactions,
            setAllTransactions,
            setClassificationRows,
            setDecisionRules,
          });
          const refreshed = await reconcileGroupedDecisionWorkspace(operation.result, { signal });
          return { ...operation, result: { ...operation.result, workspaceRefresh: { status: refreshed?.overview ? "updated" : "stale" } } };
        } finally {
          workspaceOperationTrackerRef.current.release(operationOwner);
        }
      }
      return operation;
    },
    sendClassificationsToTaxReview: async (transactionIds, options = {}) => {
      const result = await sendTaxClassificationsToReview({ businessId, year, transactionIds, ...options });
      if (options.skipReload !== true) await load();
      return result;
    },
    setProfileMemory: async ({ memoryKey, value, source = "user", confidenceScore = 100, effectiveFrom, notes, metadata, signal } = {}) => {
      const result = await setTaxProfileMemory({
        businessId,
        memoryKey,
        value,
        source,
        confidenceScore,
        effectiveFrom,
        notes,
        metadata,
        signal,
      });
      await load();
      return result;
    },
    previewClassificationBackfill: (options = {}) =>
      previewTaxClassificationBackfill({ businessId, year, ...options }),
    prepareDeductions: async (options = {}) => {
      const result = await prepareTaxClassifications({ businessId, year, ...options });
      const job = result?.job || result;
      setClassificationJobStatus(job || null);
      setClassificationCoverage((current) => ({
        ...(current || {}),
        jobStatus: job || null,
        classificationStatus: mapJobStatusToLifecycle(job?.status, current?.classificationStatus),
        processingCount: job?.status === "processing" ? Number(job.remaining || 0) : 0,
        remainingCount: Number(job?.remaining || 0),
        failedCount: Number(job?.failed ?? current?.failedCount ?? 0),
      }));
      return result;
    },
    exportDeductions: (options = {}) => exportTaxDeductions({ businessId, year, asOfDate, filters: filterKey ? JSON.parse(filterKey) : {}, ...options }),
  };
}

// This intentionally accepts both the normal deductions DTO and the
// classification-list DTO. Both represent the same stable transaction ID, but
// their casing differs at the API boundary.
export function patchTaxPageWithGroupedDecision(page, classifications = []) {
  if (!page || !Array.isArray(page.rows) || !Array.isArray(classifications) || !classifications.length) return page;
  const byTransactionId = new Map(
    classifications
      .filter((classification) => classification && typeof classification === "object")
      .map((classification) => [String(classification.transaction_id || classification.transactionId || ""), classification])
      .filter(([transactionId]) => transactionId)
  );
  if (!byTransactionId.size) return page;
  return {
    ...page,
    rows: page.rows.map((row) => {
      const transactionId = stableTaxRowId(row);
      const classification = transactionId ? byTransactionId.get(transactionId) : null;
      return classification ? patchTaxRowWithClassification(row, classification) : row;
    }),
  };
}

function applyGroupedDecisionResult({ result, setTransactions, setAllTransactions, setClassificationRows, setDecisionRules }) {
  const classifications = Array.isArray(result?.classifications) ? result.classifications : [];
  if (!classifications.length) return;
  const patchPage = (page) => patchTaxPageWithGroupedDecision(page, classifications);
  setTransactions(patchPage);
  setAllTransactions(patchPage);
  setClassificationRows(patchPage);
  if (result?.rule && typeof result.rule === "object") {
    setDecisionRules((current) => upsertGroupedDecisionRule(current, result.rule));
  }
}

function patchTaxRowWithClassification(row = {}, classification = {}) {
  const metadata = {
    ...(row?.metadata && typeof row.metadata === "object" ? row.metadata : {}),
    ...(classification.metadata && typeof classification.metadata === "object" ? classification.metadata : {}),
  };
  const taxTreatment = classification.tax_treatment ?? classification.taxTreatment ?? row.taxTreatment ?? row.tax_treatment ?? null;
  const classificationStatus = classification.classification_status ?? classification.classificationStatus ?? row.classificationStatus ?? row.classification_status ?? null;
  const source = classification.source ?? row.source ?? row.source_type ?? null;
  const updatedAt = classification.updated_at ?? classification.updatedAt ?? row.updatedAt ?? row.updated_at ?? null;
  const taxCategory = classification.tax_category ?? classification.taxCategory ?? row.taxCategory ?? row.tax_category ?? null;
  const deductibilityStatus = classification.deductibility_status ?? classification.deductibilityStatus ?? row.deductibilityStatus ?? row.deductibility_status ?? null;
  const deductiblePercent = classification.deductible_percent ?? classification.deductiblePercent ?? row.deductiblePercent ?? row.deductible_percent ?? null;
  const deductibleAmount = classification.deductible_amount ?? classification.deductibleAmount ?? row.deductibleAmount ?? row.deductible_amount ?? null;
  const nondeductibleAmount = classification.nondeductible_amount ?? classification.nondeductibleAmount ?? row.nondeductibleAmount ?? row.nondeductible_amount ?? null;
  const capitalizableAmount = classification.capitalizable_amount ?? classification.capitalizableAmount ?? row.capitalizableAmount ?? row.capitalizable_amount ?? null;
  const requiresReview = classification.requires_review ?? classification.requiresReview ?? row.requiresReview ?? row.requires_review ?? false;
  const userOverride = classification.user_override ?? classification.userOverride ?? row.userOverride ?? row.user_override ?? false;
  const cpaOverride = classification.cpa_override ?? classification.cpaOverride ?? row.cpaOverride ?? row.cpa_override ?? false;
  return {
    ...row,
    taxCategory,
    tax_category: taxCategory,
    taxTreatment,
    tax_treatment: taxTreatment,
    deductibilityStatus,
    deductibility_status: deductibilityStatus,
    deductiblePercent,
    deductible_percent: deductiblePercent,
    deductibleAmount,
    deductible_amount: deductibleAmount,
    nondeductibleAmount,
    nondeductible_amount: nondeductibleAmount,
    capitalizableAmount,
    capitalizable_amount: capitalizableAmount,
    classificationStatus,
    classification_status: classificationStatus,
    status: classificationStatus || row.status,
    confidenceScore: classification.confidence_score ?? classification.confidenceScore ?? row.confidenceScore ?? row.confidence_score ?? null,
    confidence_score: classification.confidence_score ?? classification.confidenceScore ?? row.confidence_score ?? row.confidenceScore ?? null,
    confidenceLevel: classification.confidence_level ?? classification.confidenceLevel ?? row.confidenceLevel ?? row.confidence_level ?? null,
    confidence_level: classification.confidence_level ?? classification.confidenceLevel ?? row.confidence_level ?? row.confidenceLevel ?? null,
    requiresReview: requiresReview === true,
    requires_review: requiresReview === true,
    userOverride: userOverride === true,
    user_override: userOverride === true,
    cpaOverride: cpaOverride === true,
    cpa_override: cpaOverride === true,
    source,
    source_type: source,
    reason: classification.reason ?? row.reason ?? null,
    updatedAt,
    updated_at: updatedAt,
    metadata,
    override: {
      ...(row?.override && typeof row.override === "object" ? row.override : {}),
      hasOverride: userOverride === true || cpaOverride === true,
      source,
      lastChangedAt: updatedAt,
    },
  };
}

function stableTaxRowId(row = {}) {
  const value = row?.transactionId ?? row?.transaction_id ?? row?.id ?? row?.raw?.transactionId ?? row?.raw?.transaction_id ?? row?.raw?.id;
  return value == null || value === "" ? null : String(value);
}

function upsertGroupedDecisionRule(rules, rule) {
  const current = Array.isArray(rules) ? rules : [];
  const accountKey = String(rule.accountKey || rule.accountName || "").trim().toLowerCase();
  const withoutPrevious = current.filter((currentRule) => {
    const currentKey = String(currentRule?.accountKey || currentRule?.accountName || "").trim().toLowerCase();
    return currentKey !== accountKey;
  });
  return [...withoutPrevious, rule].sort((a, b) => String(a?.accountName || "").localeCompare(String(b?.accountName || "")));
}

function isActiveClassificationStatus(status) {
  return ["queued", "processing", "delayed", "stalled", "classification_queued", "classifying"].includes(status);
}

function isTerminalJobStatus(status) {
  return ["completed", "completed_with_review", "failed"].includes(status);
}

function mapJobStatusToLifecycle(status, fallback = null) {
  if (status === "queued") return "classification_queued";
  if (status === "delayed") return "classification_queued";
  if (status === "processing") return "classifying";
  if (status === "stalled") return "classifying";
  if (status === "completed") return "classification_complete";
  if (status === "completed_with_review") return "classification_review_required";
  if (status === "failed") return "classification_failed";
  return fallback;
}

export async function withBoundedReadRetry(operation, { signal, delayMs = 150 } = {}) {
  try {
    return await operation();
  } catch (error) {
    if (signal?.aborted || error?.code === "request_aborted" || error?.retryable !== true) throw error;
    await abortableDelay(delayMs, signal);
    return operation();
  }
}

function abortableDelay(delayMs, signal) {
  if (signal?.aborted) return Promise.reject(Object.assign(new Error("Request aborted."), { code: "request_aborted" }));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, delayMs);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(Object.assign(new Error("Request aborted."), { code: "request_aborted" }));
    }, { once: true });
  });
}

async function fetchAllPostedTransactions({ businessId, year, refresh = false, signal }) {
  const limit = 200;
  const rows = [];
  let latestPage = null;
  for (let offset = 0; ; offset += limit) {
    const page = await getTaxPostedTransactions({ businessId, year, limit, offset, refresh, signal });
    const pageRows = Array.isArray(page?.rows) ? page.rows : [];
    rows.push(...pageRows);
    latestPage = page;
    if (!page?.pagination?.hasMore || !pageRows.length) break;
  }
  return {
    ...(latestPage || {}),
    rows,
    pagination: {
      ...(latestPage?.pagination || {}),
      limit,
      offset: 0,
      returned: rows.length,
      total: latestPage?.pagination?.total ?? rows.length,
      hasMore: false,
    },
  };
}

function valueOrNull(result) {
  return result?.status === "fulfilled" ? result.value : null;
}

function settle(promise) {
  return Promise.resolve(promise).then(
    (value) => ({ status: "fulfilled", value }),
    (reason) => ({ status: "rejected", reason })
  );
}

function collectResourceErrors(results = {}) {
  return Object.fromEntries(
    Object.entries(results)
      .filter(([, result]) => result?.status === "rejected" && result.reason?.code !== "request_aborted")
      .map(([keyName, result]) => [keyName, result.reason])
  );
}

function stableObject(value) {
  if (!value || typeof value !== "object") return {};
  return Object.keys(value).sort().reduce((acc, key) => {
    acc[key] = value[key];
    return acc;
  }, {});
}

function overviewFromWorkspace(workspace) {
  if (!workspace) return null;
  return {
    meta: {
      businessId: workspace.canonicalBusinessId,
      taxYear: workspace.taxYear,
      generatedAt: workspace.generatedAt,
      engineVersion: workspace.formulaVersion,
      source: "tax_workspace_projection",
    },
    projection: {
      projectionId: workspace.sourceFingerprint,
      projectionVersion: workspace.projectionVersion,
      canonicalBusinessId: workspace.canonicalBusinessId,
      taxYear: workspace.taxYear,
      refreshedAt: workspace.refreshedAt,
      generatedAt: workspace.generatedAt,
      completeness: workspace.completeness,
      estimatedDeductibleAmount: workspace.estimatedDeductibleAmount,
      evaluatedTransactionCount: workspace.evaluatedTransactionCount,
      matrixIncludedCount: workspace.matrixIncludedCount,
      outsideDeductionsCount: workspace.outsideDeductionsCount,
      questionsForYouGroupCount: workspace.questionGroupCount,
      questionCoveredUniqueCount: workspace.questionCoveredUniqueCount,
      questionMembershipOverlapCount: workspace.questionMembershipOverlapCount,
      treatmentCounts: workspace.treatmentCounts,
      actionOwnerCounts: workspace.actionOwnerCounts,
    },
    totals: { estimatedDeductibleAmount: workspace.estimatedDeductibleAmount },
    categories: workspace.matrix || [],
    warnings: workspace.warnings || [],
  };
}

// Primary classifications and posted-source rows are fetched independently.
// Tag both with the same request sequence so a background refresh cannot join
// fresh classifications to stale posted rows in the matrix.
function withTaxSnapshot(value, snapshotId) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  return { ...value, taxSnapshotId: snapshotId };
}

function updateDemoDeductionPage(page, transactionId, changes = {}) {
  if (!page || !Array.isArray(page.rows)) return page;
  const rows = page.rows.map((row) => {
    const rowId = row?.transactionId || row?.id;
    return String(rowId) === String(transactionId) ? applyDemoTaxClassification(row, changes) : row;
  });
  return { ...page, rows };
}

function applyDemoTaxClassification(row, changes = {}) {
  const taxCategory = changes.taxCategory || row.taxCategory || "unclassified";
  const deductibilityStatus = changes.deductibilityStatus || row.deductibilityStatus || "needs_review";
  const deductiblePercent = changes.deductiblePercent ?? row.deductiblePercent ?? null;
  const amount = row.absoluteAmount ?? Math.abs(Number(row.signedAmount || row.amount || 0));
  const deductibleAmount = deductiblePercent == null
    ? null
    : Math.round(Number(amount || 0) * Number(deductiblePercent)) / 100;
  const requiresReview = deductibilityStatus === "needs_review" || deductiblePercent == null;
  return {
    ...row,
    taxCategory,
    taxCategoryLabel: labelTaxCategory(taxCategory),
    deductibilityStatus,
    deductiblePercent,
    deductibleAmount,
    classificationStatus: requiresReview ? "needs_review" : "user_confirmed",
    status: requiresReview ? "needs_review" : "user_confirmed",
    statusLabel: requiresReview ? "Needs review" : "User confirmed",
    taxTreatment: changes.taxTreatment || row.taxTreatment || "ordinary_expense",
    taxTreatmentLabel: treatmentLabel(changes.taxTreatment || row.taxTreatment),
    requiresReview,
    confidenceScore: requiresReview ? Math.min(Number(row.confidenceScore || 60), 60) : 100,
    confidenceLevel: requiresReview ? "medium" : "high",
    source: "demo",
  };
}

function buildDemoClassificationResult(transactionId, changes = {}) {
  return {
    transactionId,
    taxCategory: changes.taxCategory || "unclassified",
    deductibilityStatus: changes.deductibilityStatus || "needs_review",
    deductiblePercent: changes.deductiblePercent ?? null,
    taxTreatment: changes.taxTreatment || "ordinary_expense",
    classificationStatus: changes.deductibilityStatus === "needs_review" ? "needs_review" : "user_confirmed",
    source: "demo",
  };
}

function labelTaxCategory(value) {
  return String(value || "unclassified")
    .split("_")
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ") || "Unclassified";
}

function treatmentLabel(value) {
  const normalized = String(value || "ordinary_expense").replace(/_/g, " ");
  return normalized.charAt(0).toUpperCase() + normalized.slice(1);
}

export default useTaxDeductions;
