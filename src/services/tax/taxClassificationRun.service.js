import { boundedIdChunks } from './boundedPostgrestIds.js';
import { withTaxSourceReadScope } from "./taxSourceReadScope.js";
import { createHash } from "node:crypto";
import {
  TAX_CLASSIFICATION_RUN_STATUSES,
  TAX_CLASSIFICATION_TRIGGER_SOURCES,
  normalizeTaxYear,
} from "./taxDomain.js";
import { TAX_CLASSIFICATION_ENGINE_VERSION } from "./taxEngineVersions.js";
import { getClassificationCoverage } from "./taxClassification.repository.js";
import { isUnresolvedFallbackClassification } from "./taxClassification.repository.js";
import { evaluateDeductionRules, listDeductionRules } from "./taxDeductionRule.repository.js";
import {
  getTaxClassificationSourceSnapshot, listTaxClassificationFreshnessIndex,
} from "./taxPostedTransaction.repository.js";
import { validationError } from "./taxErrors.js";

const ACTIVE_STATUSES = new Set([
  TAX_CLASSIFICATION_RUN_STATUSES.QUEUED,
  TAX_CLASSIFICATION_RUN_STATUSES.RUNNING,
]);
const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_POLL_AFTER_MS = 2_000;
const SLOW_RUN_MS = 2 * 60 * 1000;
const STALE_RUN_MS = 5 * 60 * 1000;
const RECOVERABLE_ACTIVE_STATUSES = new Set([
  TAX_CLASSIFICATION_RUN_STATUSES.QUEUED,
  TAX_CLASSIFICATION_RUN_STATUSES.RUNNING,
]);

export function getTaxClassificationRulesVersion() {
  return TAX_CLASSIFICATION_ENGINE_VERSION;
}

export async function enqueueTaxClassificationRun({
  supabase,
  businessId,
  taxYear,
  triggerSource = TAX_CLASSIFICATION_TRIGGER_SOURCES.SYSTEM,
  actorUserId = null,
  sourceRecordId = null,
  metadata = {},
  now = new Date(),
} = {}) {
  const year = requireTaxYear(taxYear);
  const snapshot = await getTaxClassificationSourceSnapshot({ supabase, businessId, taxYear: year });
  const repairUnresolvedFallback = metadata?.repairMode === "unresolved_fallback";
  const sourceFingerprint = repairUnresolvedFallback
    ? sha256(`${computeTaxClassificationSnapshotFingerprint({ businessId, taxYear: year, snapshot })}:repair_unresolved:${Number(snapshot.unresolvedCount || 0)}`)
    : computeTaxClassificationSnapshotFingerprint({ businessId, taxYear: year, snapshot });
  const rulesVersion = getTaxClassificationRulesVersion();
  const eligiblePostedCount = Number(snapshot.eligiblePostedCount || 0);
  const candidateCount = Number(snapshot.candidateCount ?? snapshot.transactionIds?.length ?? 0);
  const unclassifiedCount = Number(snapshot.unclassifiedCount ?? candidateCount ?? 0);
  const unresolvedCount = Number(snapshot.unresolvedCount || 0);
  const queuedCandidateCount = repairUnresolvedFallback && unresolvedCount > 0
    ? unresolvedCount
    : candidateCount;
  const exactRows = repairUnresolvedFallback ? [] : (snapshot.rows || []);

  if (eligiblePostedCount <= 0 || queuedCandidateCount <= 0) {
    return {
      queued: false,
      outcome: unresolvedCount > 0 ? "skip_unresolved_fallback_rows_require_reclassification" : "skip_no_unclassified_transactions",
      run: null,
      status: eligiblePostedCount <= 0
        ? "no_posted_transactions"
        : unresolvedCount > 0
          ? "classifications_required"
          : "classification_complete",
      eligiblePostedCount,
      unclassifiedCount,
      candidateCount: queuedCandidateCount,
      unresolvedCount,
    };
  }

  const suppressed = await getSuppressedMatchingTaxClassificationRun({
    supabase,
    businessId,
    taxYear: year,
    sourceFingerprint,
    rulesVersion,
  });
  if (suppressed) {
    return {
      queued: false,
      outcome: "suppressed_repeated_failure",
      run: suppressed,
      status: "classification_failed",
      eligiblePostedCount,
      unclassifiedCount,
    };
  }

  if (isMemorySupabase(supabase)) {
    const result = enqueueMemoryRun({
      supabase,
      businessId,
      taxYear: year,
      triggerSource,
      actorUserId,
      sourceRecordId,
      metadata,
      now,
      sourceFingerprint,
      rulesVersion,
      eligiblePostedCount,
      unclassifiedCount: queuedCandidateCount,
    });
    if (result?.run && exactRows.length) insertMemoryRunItems({ supabase, run: result.run, rows: exactRows, now });
    return result;
  }

  const row = runToDbRow({
    businessId,
    taxYear: year,
    triggerSource,
    actorUserId,
    sourceRecordId,
    metadata,
    now,
    sourceFingerprint,
    rulesVersion,
    eligiblePostedCount,
    unclassifiedCount: queuedCandidateCount,
  });
  const exactItems = exactRows.map((candidate) => ({
    stable_transaction_id: candidate.transactionId,
    source_fingerprint: candidate.sourceFingerprint,
    membership_snapshot_at: now.toISOString(),
  }));
  const { data, error } = exactItems.length
    ? await supabase.rpc("create_tax_classification_run_with_items", { p_run: row, p_items: exactItems })
    : await supabase.from("tax_classification_runs").insert({
      ...row,
      metadata: { ...(row.metadata || {}), exact_membership: false, legacy_aggregate_only: true },
    }).select("*").single();
  if (!error) return { queued: true, outcome: "queued", run: data || row };
  if (String(error.code || "") !== "23505") throw error;

  const existing = await getActiveTaxClassificationRun({
    supabase,
    businessId,
    taxYear: year,
    sourceFingerprint,
    rulesVersion,
  });
  if (existing) return { queued: false, outcome: "existing_active_run", run: existing };
  const failed = await getMatchingTaxClassificationRun({
    supabase,
    businessId,
    taxYear: year,
    sourceFingerprint,
    rulesVersion,
    statuses: [TAX_CLASSIFICATION_RUN_STATUSES.FAILED],
  });
  if (failed && Number(failed.attempt_count || 0) < Number(failed.max_attempts || DEFAULT_MAX_ATTEMPTS)) {
    const retried = await updateRun({
      supabase,
      runId: failed.id,
      patch: {
        status: TAX_CLASSIFICATION_RUN_STATUSES.QUEUED,
        locked_at: null,
        locked_by: null,
        failed_at: null,
        dead_lettered_at: null,
        last_error_code: null,
        last_error_message: null,
        process_after: now.toISOString(),
        heartbeat_at: now.toISOString(),
      },
    });
    return { queued: true, outcome: "retried_failed_run", run: retried };
  }
  return { queued: false, outcome: "existing_unretryable_run", run: failed || null };
}

export async function computeTaxClassificationSourceFingerprint({ supabase, businessId, taxYear } = {}) {
  const year = requireTaxYear(taxYear);
  const snapshot = await getTaxClassificationSourceSnapshot({ supabase, businessId, taxYear: year });
  return computeTaxClassificationSnapshotFingerprint({ businessId, taxYear: year, snapshot });
}

export function computeTaxClassificationSnapshotFingerprint({ businessId, taxYear, snapshot = {} } = {}) {
  const versions = (snapshot.rows || []).map((row) => ({
    id: String(row.transactionId || row.transaction_id || ""),
    version: String(row.sourceFingerprint || row.source_fingerprint || ""),
  })).filter((row) => row.id).sort((a, b) => a.id.localeCompare(b.id) || a.version.localeCompare(b.version));
  const ids = versions.length ? versions.map((row) => row.id) : (snapshot.transactionIds || []).map(String).filter(Boolean).sort();
  const unclassifiedCount = Number(snapshot.unclassifiedCount ?? ids.length);
  const payload = JSON.stringify({
    businessId,
    taxYear,
    rulesVersion: getTaxClassificationRulesVersion(),
    recoveryContract: "fuel-account-recovery-v1",
    count: unclassifiedCount || ids.length,
    identities: versions.length ? versions : ids,
  });
  return sha256(payload);
}

export async function getLatestTaxClassificationRun({ supabase, businessId, taxYear } = {}) {
  const year = requireTaxYear(taxYear);
  if (isMemorySupabase(supabase)) {
    return (supabase.store.tax_classification_runs || [])
      .filter((row) => row.business_id === businessId && Number(row.tax_year) === year)
      .sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")) || String(b.id || "").localeCompare(String(a.id || "")))[0] || null;
  }
  const { data, error } = await supabase
    .from("tax_classification_runs")
    .select("*")
    .eq("business_id", businessId)
    .eq("tax_year", year)
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return data || null;
}

export async function listTaxClassificationRunItems({ supabase, businessId, taxYear, runId, lifecycleStates = [] } = {}) {
  const year = requireTaxYear(taxYear);
  if (!runId) return [];
  if (isMemorySupabase(supabase)) {
    const allowed = new Set(lifecycleStates);
    return (supabase.store.tax_classification_run_items || []).filter((row) =>
      row.run_id === runId && row.business_id === businessId && Number(row.tax_year) === year && (!allowed.size || allowed.has(row.lifecycle_state))
    );
  }
  let query = supabase.from("tax_classification_run_items").select("id,run_id,business_id,tax_year,stable_transaction_id,source_fingerprint,lifecycle_state,attempt_count,last_attempt_at,next_retry_at,completed_at,updated_at")
    .eq("business_id", businessId).eq("tax_year", year).eq("run_id", runId).order("created_at", { ascending: true });
  if (lifecycleStates.length) query = query.in("lifecycle_state", lifecycleStates);
  const { data, error } = await query;
  if (error) throw error;
  return data || [];
}

export async function updateTaxClassificationRunItems({ supabase, runId, transactionIds = [], patch = {} } = {}) {
  const ids = [...new Set(transactionIds.map(String).filter(Boolean))];
  if (!runId || !ids.length) return [];
  const safePatch = Object.fromEntries(Object.entries(patch).filter(([key]) => [
    "lifecycle_state", "safe_reason_code", "attempt_count", "last_attempt_at", "next_retry_at",
    "lease_owner", "lease_expires_at", "completed_at",
  ].includes(key)));
  if (isMemorySupabase(supabase)) {
    const updated = [];
    for (const row of supabase.store.tax_classification_run_items || []) {
      if (row.run_id === runId && ids.includes(String(row.stable_transaction_id))) {
        Object.assign(row, safePatch, { updated_at: new Date().toISOString() });
        updated.push(row);
      }
    }
    return updated;
  }
  const updated = [];
  for (const chunk of boundedIdChunks(ids)) {
    const { data, error } = await supabase.from("tax_classification_run_items").update(safePatch)
      .eq("run_id", runId).in("stable_transaction_id", chunk).select("id,stable_transaction_id,lifecycle_state,attempt_count,next_retry_at,completed_at");
    if (error) throw error;
    updated.push(...(data || []));
  }
  return updated;
}

function insertMemoryRunItems({ supabase, run, rows, now }) {
  supabase.store.tax_classification_run_items ||= [];
  for (const candidate of rows) {
    supabase.store.tax_classification_run_items.push({
      id: `run-item-${run.id}-${candidate.transactionId}`,
      run_id: run.id,
      business_id: run.business_id,
      tax_year: run.tax_year,
      stable_transaction_id: String(candidate.transactionId),
      source_fingerprint: candidate.sourceFingerprint,
      membership_snapshot_at: now.toISOString(),
      lifecycle_state: "queued",
      attempt_count: 0,
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
    });
  }
  run.metadata = { ...(run.metadata || {}), exact_membership: true };
  const stored = (supabase.store.tax_classification_runs || []).find(row => row.id === run.id);
  if (stored) stored.metadata = { ...(stored.metadata || {}), exact_membership: true };
}

export async function getActiveTaxClassificationRun({
  supabase,
  businessId,
  taxYear,
  sourceFingerprint = null,
  rulesVersion = null,
} = {}) {
  const year = requireTaxYear(taxYear);
  if (isMemorySupabase(supabase)) {
    return (supabase.store.tax_classification_runs || []).find((row) =>
      row.business_id === businessId &&
      Number(row.tax_year) === year &&
      (!sourceFingerprint || row.source_fingerprint === sourceFingerprint) &&
      (!rulesVersion || row.rules_version === rulesVersion) &&
      ACTIVE_STATUSES.has(row.status)
    ) || null;
  }
  let query = supabase
    .from("tax_classification_runs")
    .select("*")
    .eq("business_id", businessId)
    .eq("tax_year", year)
    .in("status", [...ACTIVE_STATUSES])
    .order("created_at", { ascending: false })
    .limit(1);
  if (sourceFingerprint) query = query.eq("source_fingerprint", sourceFingerprint);
  if (rulesVersion) query = query.eq("rules_version", rulesVersion);
  const { data, error } = await query.maybeSingle();
  if (error) throw error;
  return data || null;
}

export async function getMatchingTaxClassificationRun({
  supabase,
  businessId,
  taxYear,
  sourceFingerprint = null,
  rulesVersion = null,
  statuses = [],
} = {}) {
  const year = requireTaxYear(taxYear);
  const statusSet = new Set((statuses || []).filter(Boolean));
  if (isMemorySupabase(supabase)) {
    return (supabase.store.tax_classification_runs || [])
      .filter((row) =>
        row.business_id === businessId &&
        Number(row.tax_year) === year &&
        (!sourceFingerprint || row.source_fingerprint === sourceFingerprint) &&
        (!rulesVersion || row.rules_version === rulesVersion) &&
        (!statusSet.size || statusSet.has(row.status))
      )
      .sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")) || String(b.id || "").localeCompare(String(a.id || "")))[0] || null;
  }
  let query = supabase
    .from("tax_classification_runs")
    .select("*")
    .eq("business_id", businessId)
    .eq("tax_year", year)
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(1);
  if (sourceFingerprint) query = query.eq("source_fingerprint", sourceFingerprint);
  if (rulesVersion) query = query.eq("rules_version", rulesVersion);
  if (statusSet.size) query = query.in("status", [...statusSet]);
  const { data, error } = await query.maybeSingle();
  if (error) throw error;
  return data || null;
}

export async function getSuppressedMatchingTaxClassificationRun({
  supabase,
  businessId,
  taxYear,
  sourceFingerprint,
  rulesVersion,
} = {}) {
  const run = await getMatchingTaxClassificationRun({
    supabase,
    businessId,
    taxYear,
    sourceFingerprint,
    rulesVersion,
    statuses: [TAX_CLASSIFICATION_RUN_STATUSES.DEAD_LETTER],
  });
  if (!run || !isSuppressibleFailureCode(run.last_error_code || run.lastErrorCode)) return null;
  return run;
}

export function getTaxClassificationLifecycleStatus(options = {}) {
  return withTaxSourceReadScope(() => readTaxClassificationLifecycleStatus(options));
}
async function readTaxClassificationLifecycleStatus({ supabase, businessId, taxYear } = {}) {
  const year = requireTaxYear(taxYear);
  const [sourceSnapshot, latestRun, activeRun] = await Promise.all([
    getTaxClassificationSourceSnapshot({ supabase, businessId, taxYear: year }),
    getLatestTaxClassificationRun({ supabase, businessId, taxYear: year }),
    getActiveTaxClassificationRun({ supabase, businessId, taxYear: year }),
  ]);
  const eligiblePostedCount = Number(sourceSnapshot.eligiblePostedCount || 0);
  const coverage = await getClassificationCoverage({ supabase, businessId, taxYear: year, eligiblePostedCount,
    classificationRows: await listTaxClassificationFreshnessIndex({ supabase, businessId, taxYear: year }) });
  const staleAwareCoverage = {
    ...coverage,
    classifiedCount: sourceSnapshot.classifiedCount,
    unclassifiedCount: sourceSnapshot.unclassifiedCount,
    unresolvedCount: sourceSnapshot.unresolvedCount ?? coverage.unresolvedCount ?? 0,
    missingEvaluationCount: sourceSnapshot.candidateCount ?? coverage.missingEvaluationCount ?? 0,
  };
  const job = buildTaxClassificationJobStatus({ run: activeRun || latestRun, coverage: staleAwareCoverage, now: new Date() });
  const selectedRun = activeRun || latestRun;
  const hasExactMembership = selectedRun?.metadata?.exact_membership === true;
  const exactItems = hasExactMembership
    ? await listTaxClassificationRunItems({ supabase, businessId, taxYear: year, runId: selectedRun.id })
    : [];
  if (hasExactMembership) applyExactMembershipToJob(job, exactItems);
  const ruleReadiness = await getClassificationRuleReadiness({
    supabase,
    businessId,
    taxYear: year,
    sourceSnapshot,
  });
  const processingCount = activeRun?.status === TAX_CLASSIFICATION_RUN_STATUSES.RUNNING && !hasExhaustedAttempts(activeRun)
    ? Math.max(0, Number(activeRun.queued_count || 0))
    : 0;
  const failedCount = Number(coverage.failedCount || latestRun?.failed_count || 0);
  const normalizedCoverage = {
    ...staleAwareCoverage,
    eligiblePostedCount,
    candidateCount: sourceSnapshot.candidateCount,
    processingCount,
    remainingCount: activeRun ? job.remaining : sourceSnapshot.candidateCount,
    failedCount,
    jobStatus: job,
    latestRun: latestRun ? normalizeRun(latestRun) : null,
    activeRun: activeRun ? normalizeRun(activeRun) : null,
    lastRunAt: latestRun?.completed_at || latestRun?.failed_at || latestRun?.heartbeat_at || latestRun?.created_at || coverage.lastRunAt || null,
    rulesVersion: latestRun?.rules_version || getTaxClassificationRulesVersion(),
    ruleReadiness,
    hasApprovedApplicableRules: ruleReadiness.hasApprovedApplicableRules,
    approvedApplicableRuleCount: ruleReadiness.approvedApplicableRuleCount,
  };
  normalizedCoverage.classificationStatus = deriveLifecycleStatus({ coverage: normalizedCoverage, latestRun, activeRun });
  return normalizedCoverage;
}

export function getTaxClassificationJobStatus(options = {}) {
  return withTaxSourceReadScope(() => readTaxClassificationJobStatus(options));
}
async function readTaxClassificationJobStatus({ supabase, businessId, taxYear } = {}) {
  const year = requireTaxYear(taxYear);
  const [activeRun, latestRun] = await Promise.all([
    getActiveTaxClassificationRun({ supabase, businessId, taxYear: year }),
    getLatestTaxClassificationRun({ supabase, businessId, taxYear: year }),
  ]);
  if (activeRun || latestRun) {
    const sourceSnapshot = await getTaxClassificationSourceSnapshot({ supabase, businessId, taxYear: year });
    const coverage = await getClassificationCoverage({
      supabase,
      businessId,
      taxYear: year,
      eligiblePostedCount: Number(sourceSnapshot.eligiblePostedCount || 0),
      classificationRows: await listTaxClassificationFreshnessIndex({ supabase, businessId, taxYear: year }),
    });
    const reconciledCoverage = {
      ...coverage,
      classifiedCount: sourceSnapshot.classifiedCount,
      unclassifiedCount: sourceSnapshot.unclassifiedCount,
    };
    const selectedRun = activeRun || latestRun;
    const job = buildTaxClassificationJobStatus({ run: selectedRun, coverage: reconciledCoverage });
    if (selectedRun?.metadata?.exact_membership === true) {
      const items = await listTaxClassificationRunItems({ supabase, businessId, taxYear: year, runId: selectedRun.id });
      applyExactMembershipToJob(job, items);
    }
    return job;
  }
  const lifecycle = await getTaxClassificationLifecycleStatus({ supabase, businessId, taxYear: year });
  return lifecycle.jobStatus || buildTaxClassificationJobStatus({ run: null, coverage: lifecycle });
}

export async function claimTaxClassificationRuns({ supabase, workerId, batchSize = 5, now = new Date() } = {}) {
  if (isMemorySupabase(supabase)) return claimMemoryRuns({ supabase, workerId, batchSize, now });
  const { data, error } = await supabase.rpc("claim_tax_classification_runs", {
    p_worker_id: workerId,
    p_batch_size: batchSize,
    p_now: now.toISOString(),
  });
  if (error) throw error;
  return data || [];
}

export async function requeueTaxClassificationRun({ supabase, runId, progress = {}, processAfter = new Date(), now = new Date() } = {}) {
  return updateRun({ supabase, runId, patch: {
    status: TAX_CLASSIFICATION_RUN_STATUSES.QUEUED,
    locked_at: null,
    locked_by: null,
    heartbeat_at: now.toISOString(),
    process_after: processAfter.toISOString(),
    ...progressPatch(progress),
  } });
}

export async function heartbeatTaxClassificationRun({ supabase, runId, progress = {}, now = new Date() } = {}) {
  return updateRun({ supabase, runId, patch: {
    status: TAX_CLASSIFICATION_RUN_STATUSES.RUNNING,
    heartbeat_at: now.toISOString(),
    ...progressPatch(progress),
  } });
}

export async function completeTaxClassificationRun({ supabase, runId, status, progress = {}, now = new Date() } = {}) {
  const terminalStatus = status === TAX_CLASSIFICATION_RUN_STATUSES.REVIEW_REQUIRED
    ? TAX_CLASSIFICATION_RUN_STATUSES.REVIEW_REQUIRED
    : TAX_CLASSIFICATION_RUN_STATUSES.COMPLETED;
  return updateRun({ supabase, runId, patch: {
    status: terminalStatus,
    locked_at: null,
    locked_by: null,
    heartbeat_at: now.toISOString(),
    completed_at: now.toISOString(),
    ...progressPatch(progress),
  } });
}

export async function failTaxClassificationRun({ supabase, runId, error, retryAt = null, now = new Date() } = {}) {
  const run = await findRun({ supabase, runId });
  const retryable = error?.retryable !== false;
  const exhausted = !retryable || Number(run?.attempt_count || 0) >= Number(run?.max_attempts || DEFAULT_MAX_ATTEMPTS);
  const status = exhausted ? TAX_CLASSIFICATION_RUN_STATUSES.DEAD_LETTER : TAX_CLASSIFICATION_RUN_STATUSES.FAILED;
  return updateRun({ supabase, runId, patch: {
    status,
    locked_at: null,
    locked_by: null,
    heartbeat_at: now.toISOString(),
    failed_at: now.toISOString(),
    dead_lettered_at: exhausted ? now.toISOString() : null,
    process_after: retryAt ? retryAt.toISOString() : now.toISOString(),
    ...progressPatch(error?.details?.progress || {}),
    last_error_code: sanitizeErrorCode(error),
    last_error_message: sanitizeErrorMessage(error),
  } });
}

export function mapClassificationStatusToCalculationBlocker(classificationStatus) {
  if (classificationStatus === "classification_complete") return null;
  if (classificationStatus === "classification_review_required") return "classification_review_required";
  if (classificationStatus === "classification_queued" || classificationStatus === "classifying") return "classification_in_progress";
  if (classificationStatus === "classification_failed" || classificationStatus === "failed") return "classification_failed";
  return "classifications_required";
}

async function getClassificationRuleReadiness({ supabase, businessId, taxYear, sourceSnapshot = {} } = {}) {
  try {
    const [rules, unresolved] = await Promise.all([
      listDeductionRules({ supabase, businessId, taxYear, includeInactive: false }),
      listTaxClassificationFreshnessIndex({ supabase, businessId, taxYear }).then((rows) => ({ rows: rows.filter(isUnresolvedFallbackClassification) })),
    ]);
    const contexts = [
      ...(sourceSnapshot.rows || []).map((row) => ({
        date: row.transactionDate || row.date,
        direction: row.direction,
        taxonomy_type: row.taxonomyType || row.taxonomy_type,
        transaction_type: row.transactionType || row.transaction_type,
        bookkeeping_category: row.qboAccountName || row.bookkeepingCategory,
        qbo_account_id: row.qboAccountId,
        qbo_account_name: row.qboAccountName,
        qbo_account_type: row.qboAccountType,
        qbo_account_subtype: row.qboAccountSubtype,
        normalized_qbo_account_name: row.normalizedQboAccountName,
        normalized_qbo_account_type: row.normalizedQboAccountType,
        normalized_qbo_account_subtype: row.normalizedQboAccountSubtype,
      })),
      ...(unresolved.rows || []).map((row) => ({
        date: row.transaction_date,
        bookkeeping_category: row.source_qbo_account_name || row.metadata?.source_qbo_account_name || row.metadata?.bookkeeping_category,
        qbo_account_id: row.source_qbo_account_id || row.metadata?.source_qbo_account_id,
        qbo_account_name: row.source_qbo_account_name || row.metadata?.source_qbo_account_name || row.metadata?.bookkeeping_category,
        qbo_account_type: row.metadata?.source_qbo_account_type,
        qbo_account_subtype: row.metadata?.source_qbo_account_subtype,
        normalized_qbo_account_name: row.metadata?.normalized_qbo_account_name,
        normalized_qbo_account_type: row.metadata?.normalized_qbo_account_type,
        normalized_qbo_account_subtype: row.metadata?.normalized_qbo_account_subtype,
        taxonomy_type: row.metadata?.taxonomy_type,
        transaction_type: row.source_qbo_txn_type || row.metadata?.source_qbo_txn_type,
      })),
    ];
    const matchedRuleCodes = new Set();
    let matchingRows = 0;
    for (const context of contexts) {
      const evaluation = evaluateDeductionRules({ rules, transactionContext: context, businessId });
      if (evaluation.selected || evaluation.rules.length) {
        matchingRows += 1;
        for (const rule of evaluation.rules) matchedRuleCodes.add(rule.rule_code);
      }
    }
    return {
      status: rules.length > 0
        ? matchingRows > 0
          ? "approved_applicable_rules_available"
          : "approved_rules_do_not_match_current_rows"
        : "approved_rules_unavailable",
      activeApprovedRuleCount: rules.length,
      approvedApplicableRuleCount: matchedRuleCodes.size,
      matchingCandidateCount: matchingRows,
      hasApprovedApplicableRules: matchedRuleCodes.size > 0,
      matchedRuleCodes: [...matchedRuleCodes].sort(),
    };
  } catch (err) {
    return {
      status: "rule_readiness_unavailable",
      activeApprovedRuleCount: null,
      approvedApplicableRuleCount: null,
      matchingCandidateCount: null,
      hasApprovedApplicableRules: null,
      errorCode: err?.code || "rule_readiness_failed",
    };
  }
}

function deriveLifecycleStatus({ coverage, latestRun, activeRun }) {
  if (coverage.eligiblePostedCount <= 0) return "no_posted_transactions";
  if (activeRun && hasExhaustedAttempts(activeRun)) return "classification_failed";
  if (activeRun?.status === TAX_CLASSIFICATION_RUN_STATUSES.QUEUED) return "classification_queued";
  if (activeRun?.status === TAX_CLASSIFICATION_RUN_STATUSES.RUNNING) return "classifying";
  if ([TAX_CLASSIFICATION_RUN_STATUSES.FAILED, TAX_CLASSIFICATION_RUN_STATUSES.DEAD_LETTER].includes(latestRun?.status) || coverage.failedCount > 0) return "classification_failed";
  if (coverage.unclassifiedCount > 0) return "ready_to_classify";
  if (coverage.needsReviewCount > 0) return "classification_review_required";
  return "classification_complete";
}

export function buildTaxClassificationJobStatus({ run, coverage = {}, now = new Date() } = {}) {
  const normalizedRun = normalizeRun(run);
  const queuedTarget = numberOrNull(normalizedRun?.queuedCount ?? normalizedRun?.queued_count);
  const progressTarget = queuedTarget != null && queuedTarget > 0 ? queuedTarget : null;
  const totalEligible = numberOrNull(normalizedRun?.totalEligible ?? normalizedRun?.total_eligible);
  const total = Math.max(0, Number(
    progressTarget
    ?? totalEligible
    ?? coverage.eligiblePostedCount
    ?? coverage.eligible_posted_count
    ?? 0
  ));
  const coverageProcessed = Number(coverage.evaluatedCount ?? coverage.classifiedCount ?? 0) + Number(coverage.failedCount || 0);
  const runProcessed = normalizedRun?.processedCount ?? normalizedRun?.processed_count ?? null;
  const hasCoverageAuthority = Number.isFinite(Number(coverage.eligiblePostedCount ?? coverage.eligible_posted_count));
  const processed = Math.min(total, Math.max(0, Number(
    normalizedRun ? runProcessed ?? 0 : hasCoverageAuthority ? coverageProcessed : 0
  )));
  const remaining = Math.max(0, Number(
    normalizedRun
      ? progressTarget != null
        ? progressTarget - processed
        : total - processed
      : hasCoverageAuthority
      ? coverage.missingEvaluationCount ?? coverage.missing_evaluation_count ?? coverage.remainingCount ?? coverage.remaining_count ?? coverage.unclassifiedCount ?? coverage.unclassified_count ?? (total - processed)
      : normalizedRun?.queuedCount ?? normalizedRun?.queued_count ?? (total - processed)
  ));
  const rawStatus = normalizedRun?.status || null;
  const isRunning = rawStatus === TAX_CLASSIFICATION_RUN_STATUSES.RUNNING;
  const isQueued = rawStatus === TAX_CLASSIFICATION_RUN_STATUSES.QUEUED;
  const isExhausted = hasExhaustedAttempts(normalizedRun);
  const lastHeartbeatAt = normalizedRun?.heartbeatAt || normalizedRun?.heartbeat_at || normalizedRun?.locked_at || normalizedRun?.startedAt || null;
  const runAgeMs = elapsedMs(normalizedRun?.startedAt || normalizedRun?.queuedAt || normalizedRun?.created_at, now);
  const heartbeatAgeMs = elapsedMs(lastHeartbeatAt, now);
  const isSlow = Number.isFinite(runAgeMs) && runAgeMs >= SLOW_RUN_MS && [TAX_CLASSIFICATION_RUN_STATUSES.QUEUED, TAX_CLASSIFICATION_RUN_STATUSES.RUNNING].includes(rawStatus);
  const isStalled = isRunning && Number.isFinite(heartbeatAgeMs) && heartbeatAgeMs >= STALE_RUN_MS;
  const isDelayed = isQueued && isSlow && !isExhausted;
  const status = publicJobStatus(rawStatus, coverage, { isDelayed, isStalled, isExhausted });
  const coverageRemaining = Math.max(0, Number(
    coverage.missingEvaluationCount
    ?? coverage.missing_evaluation_count
    ?? coverage.unclassifiedCount
    ?? coverage.unclassified_count
    ?? 0
  ));
  const displayProcessed = status === "not_started" ? 0 : processed;
  const displayRemaining = status === "not_started" ? coverageRemaining : remaining;
  return {
    jobId: normalizedRun?.id || null,
    status,
    rawStatus,
    total,
    processed: displayProcessed,
    remaining: displayRemaining,
    autoClassified: Math.max(0, Number(normalizedRun?.autoClassifiedCount ?? normalizedRun?.auto_classified_count ?? coverage.autoClassifiedCount ?? 0)),
    needsReview: Math.max(0, Number(normalizedRun?.reviewRequiredCount ?? normalizedRun?.review_required_count ?? coverage.needsReviewCount ?? 0)),
    unresolved: Math.max(0, Number(coverage.unresolvedCount ?? coverage.unresolved_count ?? 0)),
    excluded: Math.max(0, Number(normalizedRun?.excludedCount ?? normalizedRun?.excluded_count ?? coverage.excludedCount ?? 0)),
    failed: Math.max(0, Number(normalizedRun?.failedCount ?? normalizedRun?.failed_count ?? coverage.failedCount ?? 0)),
    queuedAt: normalizedRun?.queuedAt || normalizedRun?.queued_at || null,
    startedAt: normalizedRun?.startedAt || normalizedRun?.started_at || null,
    heartbeatAt: normalizedRun?.heartbeatAt || normalizedRun?.heartbeat_at || null,
    completedAt: normalizedRun?.completedAt || normalizedRun?.completed_at || null,
    failedAt: normalizedRun?.failedAt || normalizedRun?.failed_at || null,
    errorCode: normalizedRun?.lastErrorCode || normalizedRun?.last_error_code || (isExhausted ? "classification_attempts_exhausted" : null),
    canRetry: (status === "failed" || isStalled) && !isExhausted,
    isSlow,
    isDelayed,
    isExhausted,
    isStalled,
    evaluatedAt: now.toISOString(),
    pollAfterMs: status === "queued" ? DEFAULT_POLL_AFTER_MS : ["processing", "delayed", "stalled"].includes(status) ? 3000 : null,
    hasExactMembership: normalizedRun?.metadata?.exact_membership === true,
    exactTransactionIds: [],
  };
}

function applyExactMembershipToJob(job, items = []) {
  const activeStates = new Set(["queued", "retry_scheduled", "processing", "failed_retryable"]);
  const active = items.filter((item) => activeStates.has(item.lifecycle_state));
  const customerNoticeMembership = buildCustomerTaxEvaluationNoticeMembership({ job, items });
  job.total = active.length;
  job.remaining = active.length;
  job.hasExactMembership = true;
  job.exactTransactionIds = active.map((item) => String(item.stable_transaction_id));
  job.items = active.map((item) => ({
    transactionId: String(item.stable_transaction_id),
    status: customerSafeRunItemStatus(item),
    lastCheckedAt: item.last_attempt_at || item.updated_at || null,
    nextRetryAt: item.lifecycle_state === "retry_scheduled" && item.next_retry_at ? item.next_retry_at : null,
  }));
  // Customer alerting is deliberately narrower than operational visibility.
  // Normal queued/processing/retry work remains visible to MRP and Updating,
  // but only exact items outside the server-owned processing window or in a
  // terminal/Bizzi-review state are eligible for the customer notice.
  job.customerNoticeTransactionIds = customerNoticeMembership.transactionIds;
  job.customerNoticeItems = customerNoticeMembership.items;
}

export function buildCustomerTaxEvaluationNoticeMembership({ job = {}, items = [] } = {}) {
  const activeStates = new Set(["queued", "retry_scheduled", "processing", "failed_retryable"]);
  const exceptionalStates = new Set(["failed_terminal", "blocked_tax_mapping"]);
  const serverWindowExceeded = job.isDelayed === true || job.isStalled === true || job.isExhausted === true;
  const noticeItems = uniqueRunItems(items.filter((item) => (
    exceptionalStates.has(item?.lifecycle_state)
      || (activeStates.has(item?.lifecycle_state) && (
        job.isExhausted === true
          || (item.lifecycle_state === "retry_scheduled"
            ? retryScheduleIsOverdue(item.next_retry_at, job.evaluatedAt)
            : serverWindowExceeded)
      ))
  )));
  return {
    transactionIds: noticeItems.map((item) => String(item.stable_transaction_id)),
    items: noticeItems.map((item) => ({
      transactionId: String(item.stable_transaction_id),
      lifecycleState: item.lifecycle_state,
      excludedFromEstimate: true,
    })),
  };
}

function retryScheduleIsOverdue(nextRetryAt, evaluatedAt) {
  const retryAtMs = Date.parse(nextRetryAt || "");
  const evaluatedAtMs = Date.parse(evaluatedAt || "");
  return Number.isFinite(retryAtMs) && Number.isFinite(evaluatedAtMs) && retryAtMs <= evaluatedAtMs;
}

function uniqueRunItems(items = []) {
  return [...new Map(items
    .filter((item) => item?.stable_transaction_id)
    .map((item) => [String(item.stable_transaction_id), item])).values()];
}

function customerSafeRunItemStatus(item = {}) {
  if (item.lifecycle_state === "processing") return "checking_again";
  if (item.lifecycle_state === "retry_scheduled" && item.next_retry_at) return "retry_scheduled";
  if (["failed_retryable", "failed_terminal"].includes(item.lifecycle_state)) return "needs_bizzi_review";
  return "waiting_to_be_evaluated";
}

function numberOrNull(value) {
  if (value == null || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function publicJobStatus(rawStatus, coverage = {}, timing = {}) {
  if (timing.isExhausted && RECOVERABLE_ACTIVE_STATUSES.has(rawStatus)) return "failed";
  if (timing.isStalled) return "stalled";
  if (timing.isDelayed) return "delayed";
  if (rawStatus === TAX_CLASSIFICATION_RUN_STATUSES.QUEUED) return "queued";
  if (rawStatus === TAX_CLASSIFICATION_RUN_STATUSES.RUNNING) return "processing";
  if (Number(coverage.missingEvaluationCount ?? coverage.missing_evaluation_count ?? coverage.unclassifiedCount ?? 0) > 0) return "not_started";
  if (rawStatus === TAX_CLASSIFICATION_RUN_STATUSES.REVIEW_REQUIRED) return "completed_with_review";
  if (rawStatus === TAX_CLASSIFICATION_RUN_STATUSES.COMPLETED) return "completed";
  if ([TAX_CLASSIFICATION_RUN_STATUSES.FAILED, TAX_CLASSIFICATION_RUN_STATUSES.DEAD_LETTER].includes(rawStatus)) return "failed";
  if (Number(coverage.eligiblePostedCount || 0) > 0) return Number(coverage.needsReviewCount || 0) > 0 ? "completed_with_review" : "completed";
  return "not_started";
}

function hasExhaustedAttempts(run) {
  if (!run || !RECOVERABLE_ACTIVE_STATUSES.has(run.status)) return false;
  const attempts = Number(run.attemptCount ?? run.attempt_count ?? 0);
  const maxAttempts = Number(run.maxAttempts ?? run.max_attempts ?? DEFAULT_MAX_ATTEMPTS);
  return Number.isFinite(attempts) && Number.isFinite(maxAttempts) && maxAttempts > 0 && attempts >= maxAttempts;
}

function isSuppressibleFailureCode(code) {
  return [
    "candidate_snapshot_mismatch",
    "classification_batch_all_failed",
    "invalid_default_deductible_percent",
    "tax_deduction_rules_query_failed",
  ].includes(String(code || ""));
}

export async function failExhaustedActiveTaxClassificationRuns({ supabase, now = new Date(), limit = 25 } = {}) {
  if (isMemorySupabase(supabase)) {
    const runs = ensureRuns(supabase);
    const exhausted = runs
      .filter((row) => RECOVERABLE_ACTIVE_STATUSES.has(row.status) && hasExhaustedAttempts(row))
      .slice(0, Math.max(1, Number(limit || 1)));
    for (const row of exhausted) {
      Object.assign(row, {
        status: TAX_CLASSIFICATION_RUN_STATUSES.DEAD_LETTER,
        locked_at: null,
        locked_by: null,
        failed_at: row.failed_at || now.toISOString(),
        dead_lettered_at: row.dead_lettered_at || now.toISOString(),
        heartbeat_at: row.heartbeat_at || now.toISOString(),
        last_error_code: row.last_error_code || "classification_attempts_exhausted",
        last_error_message: row.last_error_message || "Tax classification run exhausted retry attempts.",
        updated_at: now.toISOString(),
      });
    }
    return exhausted.map(normalizeRun);
  }
  const { data: candidates, error: selectError } = await supabase
    .from("tax_classification_runs")
    .select("id,status,attempt_count,max_attempts")
    .in("status", [...RECOVERABLE_ACTIVE_STATUSES])
    .order("updated_at", { ascending: true })
    .limit(Math.max(1, Number(limit || 1)) * 2);
  if (selectError) throw selectError;
  const ids = (candidates || [])
    .filter((row) => hasExhaustedAttempts(row))
    .slice(0, Math.max(1, Number(limit || 1)))
    .map((row) => row.id)
    .filter(Boolean);
  if (!ids.length) return [];
  const { data, error } = await supabase
    .from("tax_classification_runs")
    .update({
      status: TAX_CLASSIFICATION_RUN_STATUSES.DEAD_LETTER,
      locked_at: null,
      locked_by: null,
      failed_at: now.toISOString(),
      dead_lettered_at: now.toISOString(),
      last_error_code: "classification_attempts_exhausted",
      last_error_message: "Tax classification run exhausted retry attempts.",
    })
    .in("id", ids)
    .select("*");
  if (error) throw error;
  return (data || []).map(normalizeRun);
}

function elapsedMs(value, now) {
  if (!value) return null;
  const started = Date.parse(value);
  const current = Date.parse(new Date(now).toISOString());
  if (!Number.isFinite(started) || !Number.isFinite(current)) return null;
  return Math.max(0, current - started);
}

function progressPatch(progress = {}) {
  const out = {};
  const map = {
    totalEligible: "total_eligible",
    queuedCount: "queued_count",
    processedCount: "processed_count",
    autoClassifiedCount: "auto_classified_count",
    reviewRequiredCount: "review_required_count",
    excludedCount: "excluded_count",
    failedCount: "failed_count",
  };
  for (const [input, column] of Object.entries(map)) {
    if (Number.isFinite(Number(progress[input]))) out[column] = Number(progress[input]);
  }
  return out;
}

function sanitizeErrorMessage(error) {
  const raw = error?.message || error?.details?.firstError?.message || "Tax classification run failed.";
  const message = String(raw || "").replace(/\s+/g, " ").trim();
  return message ? message.slice(0, 500) : "Tax classification run failed.";
}

async function updateRun({ supabase, runId, patch }) {
  if (isMemorySupabase(supabase)) {
    const run = await findRun({ supabase, runId });
    if (!run) throw validationError("classification_run_not_found", "Tax classification run was not found.");
    Object.assign(run, patch, { updated_at: patch.updated_at || new Date().toISOString() });
    return normalizeRun(run);
  }
  const { data, error } = await supabase
    .from("tax_classification_runs")
    .update(patch)
    .eq("id", runId)
    .select("*")
    .single();
  if (error) throw error;
  return data;
}

async function findRun({ supabase, runId }) {
  if (isMemorySupabase(supabase)) return (supabase.store.tax_classification_runs || []).find((row) => row.id === runId) || null;
  const { data, error } = await supabase.from("tax_classification_runs").select("*").eq("id", runId).maybeSingle();
  if (error) throw error;
  return data || null;
}

function enqueueMemoryRun(args) {
  const runs = ensureRuns(args.supabase);
  const suppressed = runs.find((row) =>
    row.business_id === args.businessId &&
    Number(row.tax_year) === args.taxYear &&
    row.source_fingerprint === args.sourceFingerprint &&
    row.rules_version === args.rulesVersion &&
    row.status === TAX_CLASSIFICATION_RUN_STATUSES.DEAD_LETTER &&
    isSuppressibleFailureCode(row.last_error_code)
  );
  if (suppressed) {
    return { queued: false, outcome: "suppressed_repeated_failure", run: normalizeRun(suppressed) };
  }
  const existing = runs.find((row) =>
    row.business_id === args.businessId &&
    Number(row.tax_year) === args.taxYear &&
    row.source_fingerprint === args.sourceFingerprint &&
    row.rules_version === args.rulesVersion &&
    ACTIVE_STATUSES.has(row.status)
  );
  if (existing) return { queued: false, outcome: "existing_active_run", run: normalizeRun(existing) };
  const failed = runs.find((row) =>
    row.business_id === args.businessId &&
    Number(row.tax_year) === args.taxYear &&
    row.source_fingerprint === args.sourceFingerprint &&
    row.rules_version === args.rulesVersion &&
    row.status === TAX_CLASSIFICATION_RUN_STATUSES.FAILED
  );
  if (failed && Number(failed.attempt_count || 0) < Number(failed.max_attempts || DEFAULT_MAX_ATTEMPTS)) {
    Object.assign(failed, {
      status: TAX_CLASSIFICATION_RUN_STATUSES.QUEUED,
      locked_at: null,
      locked_by: null,
      failed_at: null,
      dead_lettered_at: null,
      last_error_code: null,
      last_error_message: null,
      process_after: new Date(args.now).toISOString(),
      heartbeat_at: new Date(args.now).toISOString(),
      updated_at: new Date(args.now).toISOString(),
    });
    return { queued: true, outcome: "retried_failed_run", run: normalizeRun(failed) };
  }
  const row = runToDbRow(args);
  row.id = `tax-classification-run-${runs.length + 1}`;
  runs.push(row);
  return { queued: true, outcome: "queued", run: normalizeRun(row) };
}

function claimMemoryRuns({ supabase, workerId, batchSize, now }) {
  const runs = ensureRuns(supabase);
  const currentIso = now.toISOString();
  const staleBefore = new Date(now.getTime() - 15 * 60 * 1000).toISOString();
  const due = runs
    .filter((row) => {
      const attemptsRemaining = Number(row.attempt_count || 0) < Number(row.max_attempts || DEFAULT_MAX_ATTEMPTS);
      const queuedOrRetryable = [TAX_CLASSIFICATION_RUN_STATUSES.QUEUED, TAX_CLASSIFICATION_RUN_STATUSES.FAILED].includes(row.status) &&
        String(row.process_after || "") <= currentIso &&
        (!row.locked_at || String(row.locked_at) < staleBefore);
      const staleRunning = row.status === TAX_CLASSIFICATION_RUN_STATUSES.RUNNING &&
        row.locked_at &&
        String(row.locked_at) < staleBefore;
      return attemptsRemaining && (queuedOrRetryable || staleRunning);
    })
    .sort((a, b) => String(a.process_after || "").localeCompare(String(b.process_after || "")) || String(a.created_at || "").localeCompare(String(b.created_at || "")))
    .slice(0, Math.max(1, Number(batchSize || 1)));
  for (const row of due) {
    row.status = TAX_CLASSIFICATION_RUN_STATUSES.RUNNING;
    row.locked_at = now.toISOString();
    row.locked_by = workerId;
    row.started_at ||= now.toISOString();
    row.heartbeat_at = now.toISOString();
    row.attempt_count = Number(row.attempt_count || 0) + 1;
  }
  return due.map(normalizeRun);
}

function runToDbRow({
  businessId,
  taxYear,
  triggerSource,
  actorUserId,
  sourceRecordId,
  metadata,
  now,
  sourceFingerprint,
  rulesVersion,
  eligiblePostedCount,
  unclassifiedCount,
}) {
  const iso = new Date(now).toISOString();
  return {
    business_id: businessId,
    tax_year: taxYear,
    trigger_source: triggerSource,
    status: TAX_CLASSIFICATION_RUN_STATUSES.QUEUED,
    total_eligible: Number(eligiblePostedCount || 0),
    queued_count: Number(unclassifiedCount || 0),
    processed_count: 0,
    auto_classified_count: 0,
    review_required_count: 0,
    excluded_count: 0,
    failed_count: 0,
    source_fingerprint: sourceFingerprint,
    rules_version: rulesVersion,
    attempt_count: 0,
    max_attempts: DEFAULT_MAX_ATTEMPTS,
    process_after: iso,
    queued_at: iso,
    metadata: sanitizeMetadata({ ...metadata, actor_user_id: actorUserId, source_record_id: sourceRecordId }),
    created_at: iso,
    updated_at: iso,
  };
}

function normalizeRun(row) {
  if (!row) return null;
  return {
    ...row,
    id: row.id,
    businessId: row.business_id,
    taxYear: row.tax_year,
    triggerSource: row.trigger_source,
    totalEligible: row.total_eligible,
    queuedCount: row.queued_count,
    processedCount: row.processed_count,
    autoClassifiedCount: row.auto_classified_count,
    reviewRequiredCount: row.review_required_count,
    excludedCount: row.excluded_count,
    failedCount: row.failed_count,
    rulesVersion: row.rules_version,
    sourceFingerprint: row.source_fingerprint,
    queuedAt: row.queued_at,
    startedAt: row.started_at,
    heartbeatAt: row.heartbeat_at,
    completedAt: row.completed_at,
    failedAt: row.failed_at,
    deadLetteredAt: row.dead_lettered_at,
    lastErrorCode: row.last_error_code,
  };
}

function ensureRuns(supabase) {
  supabase.store.tax_classification_runs ||= [];
  return supabase.store.tax_classification_runs;
}

function isMemorySupabase(supabase) {
  return Boolean(supabase?.store);
}

function sanitizeMetadata(metadata = {}) {
  const out = {};
  for (const [key, value] of Object.entries(metadata || {})) {
    if (/token|secret|payload|description|memo|agi|withholding/i.test(key)) continue;
    if (value == null || ["string", "number", "boolean"].includes(typeof value)) out[key] = value;
  }
  return out;
}

export function sanitizeErrorCode(error) {
  return String(error?.code || error?.name || "classification_run_failed").replace(/[^a-zA-Z0-9_:-]/g, "_").slice(0, 96);
}

function sha256(value) {
  return `sha256:${createHash("sha256").update(String(value)).digest("hex")}`;
}

function requireTaxYear(value) {
  const year = normalizeTaxYear(value);
  if (!year) throw validationError("invalid_tax_year", "Tax year must be between 2000 and 2100.", { field: "taxYear" });
  return year;
}
