import { buildMatrixRuleCoverage } from "./taxMatrixRuleCoverage.js";
import { buildGasContext } from "./taxVehicleMileagePresentation.js";
import { hasConfirmedVehicleElection, attachVehicleElectionEvidence, vehicleMethodNeedsConfirmation, isVehicleExpenseRow, vehicleTreatmentProvenanceLabel } from "./taxVehicleAuthority.js";
import { createHash, randomUUID } from "node:crypto";
import { getDeductionsOverview, listDeductionTransactions } from "./taxDeductionsApi.service.js";
import { mapDeductionTransactionRow } from "../../components/Tax/Deductions/deductionsWorkspaceViewModel.js";
import {
  TAX_DEDUCTIONS_LIFECYCLE_OUTCOMES,
  buildTaxDeductionsLifecycleProjection,
} from "./taxDeductionsLifecycleProjection.js";
import { TAX_DEDUCTIONS_ENGINE_VERSION } from "./taxEngineVersions.js";
import { listTaxPostingSourceRows } from "./taxPostedTransaction.repository.js";
import { listTaxClassifications, listTaxWorkspaceClassificationSnapshot } from "./taxClassification.repository.js";
import { listVehicleDeductionWorkflows } from "./taxVehicleDeduction.service.js";

export const TAX_WORKSPACE_PROJECTION_VERSION = "tax-workspace-v2";
export const TAX_WORKSPACE_LEGACY_PROJECTION_VERSION = "tax-workspace-v1";
export const TAX_WORKSPACE_FORMULA_VERSION = `${TAX_DEDUCTIONS_ENGINE_VERSION}:identity-contract-v2.10-fuel-account-coverage`;
export const TAX_WORKSPACE_AMOUNT_CONTRACT_VERSION = "signed-treatment-amounts-v1";
const PAGE_SIZE = 200;
const MAX_QUESTIONS = 50;

export async function buildAndPersistTaxWorkspaceProjection({ supabase, businessId, taxYear, asOfDate } = {}) {
  const payload = await buildCurrentTaxWorkspacePayload({ supabase, businessId, taxYear, asOfDate });
  const record = await persist({ supabase, payload });
  return { projectionId: record.id, created: record.created_at === record.updated_at || false, payload };
}

// A saved Tax answer changes treatment, not the posted bookkeeping population.
// Publish a new immutable identity from that population without re-scanning QBO
// sources and every page of transaction details on the save request.
export async function buildAndPersistTaxWorkspaceAfterDecision({ supabase, businessId, taxYear } = {}) {
  const record = await getLatestTaxWorkspaceProjection({ supabase, businessId, taxYear });
  if (!record) return buildAndPersistTaxWorkspaceProjection({ supabase, businessId, taxYear });
  let payload;
  try {
    payload = await reconcileTaxWorkspaceProjection({ supabase, record, businessId, taxYear, publishDecisionRevision: true });
  } catch (error) {
    // Population changes need the full source builder; never publish a partial overlay.
    if (error?.code !== "tax_workspace_live_population_mismatch") throw error;
    return buildAndPersistTaxWorkspaceProjection({ supabase, businessId, taxYear });
  }
  const published = await persist({ supabase, payload });
  return { projectionId: published.id, payload };
}

// Recompute treatment-derived workspace sections from current classifications
// while retaining the immutable projection's exact evaluated population.
export async function reconcileTaxWorkspaceProjection({ supabase, record, businessId, taxYear, onStage, signal, requestId, diagnosticLogger = console.error, metricLogger = console.warn, publishDecisionRevision = false, classificationSnapshot = null } = {}) {
  if (!supabase || !businessId || !Number.isInteger(Number(taxYear))) throw coded("invalid_tax_workspace_scope");
  const baselinePayload = record?.projection_data;
  const evidence = baselinePayload?.identityEvidence || {};
  const baseline = requiredUniqueSet(evidence.evaluated, "tax_workspace_evaluated_identity_invalid");
  const matrix = requiredUniqueSet(evidence.matrixIncluded, "tax_workspace_matrix_identity_invalid");
  const outside = requiredUniqueSet(evidence.outsideDeductions, "tax_workspace_outside_identity_invalid");
  // Both reads must observe the committed command, but neither depends on the
  // other. Keep the post-write snapshot fresh without serial network waits.
  const [classificationPage, vehicleDeductions] = await Promise.all([
    timedWorkspaceStage("live_classifications", onStage, () => classificationSnapshot || listTaxWorkspaceClassificationSnapshot({
      supabase, businessId, taxYear: Number(taxYear), signal,
    })),
    timedWorkspaceStage("vehicle_deductions", onStage, () => listVehicleDeductionWorkflows({ supabase, businessId, taxYear: Number(taxYear) })),
  ]);
  const liveRows = classificationPage.rows || [];
  const malformedLiveRows = liveRows.filter((row) => !canonicalIdentifier(row?.transaction_id));
  const crossScopeRows = liveRows.filter((row) => (row?.business_id && String(row.business_id) !== String(businessId)) ||
    (row?.tax_year != null && Number(row.tax_year) !== Number(taxYear)));
  const currentRows = liveRows.filter((row) => baseline.has(String(row.transaction_id)));
  const currentMembership = inspectCanonicalValues(currentRows.map((row) => row.transaction_id));
  const currentIds = currentMembership.distinct;
  if (malformedLiveRows.length || crossScopeRows.length || currentMembership.nullCount || currentMembership.duplicateCount) {
    emitPopulationMismatchDiagnostic({ diagnosticLogger, requestId, record, evidence, liveRows });
    throw coded("tax_workspace_live_population_mismatch");
  }
  const missingIds = setDifference(baseline, currentIds);
  const extraIds = setDifference(inspectCanonicalValues(liveRows.map((row) => row.transaction_id)).distinct, baseline);
  if (publishDecisionRevision && (missingIds.size || extraIds.size)) throw coded("tax_workspace_live_population_mismatch");
  const mapped = currentRows.map((row) => mapDeductionTransactionRow({
    ...row,
    taxScopeDisposition: matrix.has(String(row.transaction_id))
      ? "expense_cogs_in_matrix"
      : outside.has(String(row.transaction_id)) ? "posted_non_expense_outside_deductions" : null,
  }));
  const payload = await timedWorkspaceStage("in_memory_reconciliation", onStage, async () => {
    const generatedAt = new Date().toISOString();
    const lifecycle = buildTaxDeductionsLifecycleProjection({ rows: attachVehicleElectionEvidence(mapped, { businessId, taxYear, workflows: vehicleDeductions }), businessId, taxYear: Number(taxYear) });
    if (!lifecycle.conservation.isConserved) throw coded("tax_workspace_identity_not_conserved");
    // This read-only overlay retains the persisted projection ID and population.
    // Its concurrency fingerprint must retain that same persisted identity too;
    // preview validates live question membership separately before confirmation.
    const sourceFingerprint = publishDecisionRevision
      ? createHash("sha256").update(JSON.stringify({
        contract: "tax-workspace-decision-revision-v1", businessId, taxYear: Number(taxYear),
        formulaVersion: TAX_WORKSPACE_FORMULA_VERSION,
        evaluated: [...baseline].sort(), matrix: [...matrix].sort(), outside: [...outside].sort(),
        classifications: [...liveRows].sort((a, b) => String(a.transaction_id).localeCompare(String(b.transaction_id))),
        vehicleDeductions,
      })).digest("hex")
      : record.source_fingerprint || baselinePayload?.sourceFingerprint;
    const currentPayload = buildPayload({
      overview: {
        projection: { completeness: baselinePayload?.completeness || record?.completeness || "complete" },
        warnings: baselinePayload?.warnings || [],
      },
      lifecycle, businessId, taxYear: Number(taxYear), sourceFingerprint, generatedAt, vehicleDeductions,
    });
    return missingIds.size
      ? restoreSparseProjectionMembers({ payload: currentPayload, baselinePayload, mappedRows: mapped, missingIds, matrix, outside })
      : currentPayload;
  });
  await timedWorkspaceStage("validation", onStage, async () => validatePayload(payload));
  if (!sameSet(new Set(payload.identityEvidence.evaluated), baseline)) {
    emitPopulationMismatchDiagnostic({ diagnosticLogger, requestId, record, evidence, liveRows });
    throw coded("tax_workspace_live_population_mismatch");
  }
  if (missingIds.size || extraIds.size) emitSparseOverlayMetric({
    metricLogger, requestId, record, missingIds, extraIds, evidence,
  });
  return payload;
}

function restoreSparseProjectionMembers({ payload, baselinePayload, mappedRows, missingIds, matrix, outside }) {
  const result = structuredClone(payload);
  const baselineEvidence = baselinePayload.identityEvidence || {};
  const resultEvidence = result.identityEvidence || {};
  const mappedById = new Map(mappedRows.map((row) => [String(row.id || row.transactionId || row.transaction_id), row]));
  const fallbackMembers = [...missingIds].map((id) => normalizeProjectionBaselineFallbackMember({
    id, baselinePayload, matrix, outside,
  }));
  const missingMatrix = new Set(fallbackMembers.filter((member) => member.scope === "matrix").map((member) => member.id));
  // A missing vehicle classification cannot inherit historical reviewed state:
  // its vehicle/date/election scope cannot be validated from aggregate totals.
  if (fallbackMembers.some(member => member.scope === "matrix" && isVehicleExpenseRow({ taxCategory: member.categoryKey }))) throw coded("tax_workspace_live_population_mismatch");

  for (const member of fallbackMembers.filter((candidate) => candidate.scope === "matrix")) {
    addUnique(resultEvidence.evaluated, member.id);
    addUnique(resultEvidence.matrixIncluded, member.id);
    addUnique(ensureIdentityPartition(resultEvidence.categories, member.categoryKey), member.id);
    addUnique(ensureIdentityPartition(resultEvidence.months, member.month), member.id);
    addUnique(ensureIdentityPartition(resultEvidence.treatments, member.treatment), member.id);
  }
  for (const member of fallbackMembers.filter((candidate) => candidate.scope === "outside_deductions")) {
    addUnique(resultEvidence.evaluated, member.id);
    addUnique(resultEvidence.outsideDeductions, member.id);
  }

  const affectedCells = new Map();
  for (const id of missingMatrix) {
    const categoryKey = uniqueMembershipKey(baselineEvidence.categories, id, "tax_workspace_category_membership_invalid");
    const month = uniqueMembershipKey(baselineEvidence.months, id, "tax_workspace_month_membership_invalid");
    affectedCells.set(`${categoryKey}\u0000${month}`, { categoryKey, month });
  }
  for (const { categoryKey, month } of affectedCells.values()) {
    const baselineRow = baselinePayload.matrix.find((row) => row.categoryKey === categoryKey);
    const baselineMonth = baselineRow?.months?.[month];
    if (!baselineRow || !baselineMonth || !Array.isArray(baselineMonth.identityManifest)) throw coded("tax_workspace_sparse_overlay_baseline_invalid");
    const baselineIds = new Set(baselineMonth.identityManifest.map(String));
    const missingCellIds = [...missingMatrix].filter((id) => baselineIds.has(id));
    const presentCellIds = [...baselineIds].filter((id) => !missingIds.has(id));
    const baselineTreatmentById = new Map(presentCellIds.map((id) => [id,
      uniqueMembershipKey(baselineEvidence.treatments, id, "tax_workspace_treatment_partition_invalid")]));
    const presentRows = presentCellIds.map((id) => mappedById.get(id));
    if (presentRows.some((row) => !row)) throw coded("tax_workspace_sparse_overlay_baseline_invalid");
    const presentBook = presentRows.reduce((sum, row) => sum + signedExpenseAmount(row), 0);
    const presentEstimated = presentCellIds.reduce((sum, id) => sum + (baselineTreatmentById.get(id) === "estimated" ? signedDeductibleAmount(mappedById.get(id)) : 0), 0);
    const presentReviewed = presentCellIds.reduce((sum, id) => sum + (baselineTreatmentById.get(id) === "reviewed" ? signedDeductibleAmount(mappedById.get(id)) : 0), 0);
    const presentNeedsInput = presentCellIds.reduce((sum, id) => sum + (baselineTreatmentById.get(id) === "needs_input" ? signedExpenseAmount(mappedById.get(id)) : 0), 0);
    const missingCounts = { estimated: 0, reviewed: 0, needs_input: 0 };
    missingCellIds.forEach((id) => { missingCounts[uniqueMembershipKey(baselineEvidence.treatments, id, "tax_workspace_treatment_partition_invalid")] += 1; });
    let resultRow = result.matrix.find((row) => row.categoryKey === categoryKey);
    if (!resultRow) {
      resultRow = { categoryKey, categoryLabel: baselineRow.categoryLabel, transactionCount: 0, identityManifest: [], months: {} };
      result.matrix.push(resultRow);
    }
    const resultMonth = resultRow.months[month] || emptyMatrixMonth();
    resultMonth.transactionCount += missingCellIds.length;
    resultMonth.identityManifest = sortedUnique([...(resultMonth.identityManifest || []), ...missingCellIds]);
    resultMonth.bookExpenseAmount = round(resultMonth.bookExpenseAmount + Number(baselineMonth.bookExpenseAmount || 0) - presentBook);
    resultMonth.estimatedTransactionCount += missingCounts.estimated;
    resultMonth.reviewedTransactionCount += missingCounts.reviewed;
    resultMonth.needsInputTransactionCount += missingCounts.needs_input;
    resultMonth.estimatedDeductibleAmount = round(resultMonth.estimatedDeductibleAmount + Number(baselineMonth.estimatedDeductibleAmount || 0) - presentEstimated);
    resultMonth.reviewedDeductibleAmount = round(resultMonth.reviewedDeductibleAmount + Number(baselineMonth.reviewedDeductibleAmount || 0) - presentReviewed);
    resultMonth.needsInputGrossExpense = round(resultMonth.needsInputGrossExpense + Number(baselineMonth.needsInputGrossExpense || 0) - presentNeedsInput);
    resultMonth.needsReviewAmount = resultMonth.needsInputGrossExpense;
    resultMonth.deductibleAmount = round(resultMonth.estimatedDeductibleAmount + resultMonth.reviewedDeductibleAmount);
    resultRow.months[month] = resultMonth;
    resultRow.identityManifest = sortedUnique([...(resultRow.identityManifest || []), ...missingCellIds]);
    resultRow.transactionCount += missingCellIds.length;
  }
  result.matrix.sort((left, right) => String(left.categoryLabel).localeCompare(String(right.categoryLabel)));
  // Missing live classifications retain their immutable matrix/audit evidence,
  // but they are not current actionable question authority. Restoring baseline
  // question memberships here produced cards whose authoritative preview had
  // zero members. The next classification/workspace revision can recreate a
  // question only from current account/category facts.
  // Aggregate-only baseline restoration cannot supply current GL/rule facts.
  // Mark coverage unavailable instead of advertising a partial rule inventory.
  if (missingMatrix.size) delete result.ruleCoverage;
  result.identityEvidence = resultEvidence;
  result.evaluatedTransactionCount = resultEvidence.evaluated.length;
  result.matrixIncludedCount = resultEvidence.matrixIncluded.length;
  result.outsideDeductionsCount = resultEvidence.outsideDeductions.length;
  result.treatmentCounts = Object.fromEntries(Object.entries(resultEvidence.treatments).map(([key, ids]) => [key, ids.length]));
  // Retained rows without live classifications need mapping follow-up. Do not
  // reinstate actionable customer questions from historical aggregate evidence.
  if (missingMatrix.size) result.actionOwnerCounts = {
    ...(result.actionOwnerCounts || {}),
    bizzi_tax_mapping_required: Number(result.actionOwnerCounts?.bizzi_tax_mapping_required || 0) + missingMatrix.size,
  };
  result.postedTransactionDeductionAmount = round(result.matrix.reduce((sum, row) => sum + Object.values(row.months).reduce((monthSum, value) => monthSum + Number(value.deductibleAmount || 0), 0), 0));
  result.estimatedDeductibleAmount = round(result.postedTransactionDeductionAmount
    + Number(result.vehicleMileageDeductionAmount || 0)
    + Number(result.otherNonTransactionDeductionAmount || 0));
  if (result.resolutionWorkflows) {
    const covered = new Set(Object.values(resultEvidence.questionGroups || {}).flat());
    result.resolutionWorkflows.transactionCount = resultEvidence.treatments.needs_input.filter(id => !covered.has(id)).length;
  }
  refreshIdentityFingerprints(result);
  result.warnings = [...(result.warnings || []), {
    code: "tax_workspace_sparse_live_overlay", severity: "low",
    message: `${missingIds.size} persisted workspace member${missingIds.size === 1 ? "" : "s"} retained immutable projection treatment because no current live overlay was available.`,
  }];
  return result;
}

// Persisted projections intentionally do not contain live classification rows. This adapter
// reconstructs only the immutable read-model memberships that the projection proves, while
// retaining explicit provenance and never inventing live authority or a user decision.
function normalizeProjectionBaselineFallbackMember({ id, baselinePayload, matrix, outside }) {
  const memberId = canonicalIdentifier(id);
  if (!memberId) throw coded("tax_workspace_sparse_overlay_baseline_invalid");
  const evidence = baselinePayload?.identityEvidence || {};
  const inMatrix = matrix.has(memberId);
  const inOutside = outside.has(memberId);
  if (inMatrix === inOutside) throw coded("tax_workspace_sparse_overlay_baseline_invalid");
  const questionGroupIds = Object.entries(evidence.questionGroups || {})
    .filter(([, ids]) => Array.isArray(ids) && ids.map(String).includes(memberId))
    .map(([groupId]) => groupId).sort();
  if (questionGroupIds.length > 1) throw coded("tax_workspace_question_membership_overlap");
  if (inOutside) {
    if (questionGroupIds.length) throw coded("tax_workspace_sparse_overlay_baseline_invalid");
    return Object.freeze({
      id: memberId, source: "projection_baseline_fallback", scope: "outside_deductions",
      categoryKey: null, month: null, treatment: null, questionGroupIds: Object.freeze([]),
    });
  }
  const categoryKey = uniqueMembershipKey(evidence.categories, memberId, "tax_workspace_category_membership_invalid");
  const month = uniqueMembershipKey(evidence.months, memberId, "tax_workspace_month_membership_invalid");
  const treatment = uniqueMembershipKey(evidence.treatments, memberId, "tax_workspace_treatment_partition_invalid");
  if (!["estimated", "reviewed", "needs_input"].includes(treatment)) {
    throw coded("tax_workspace_treatment_partition_invalid");
  }
  const matrixRow = baselinePayload.matrix?.find((row) => row.categoryKey === categoryKey);
  const matrixMonth = matrixRow?.months?.[month];
  if (!matrixRow || !Array.isArray(matrixRow.identityManifest) || !matrixRow.identityManifest.map(String).includes(memberId) ||
      !matrixMonth || !Array.isArray(matrixMonth.identityManifest) || !matrixMonth.identityManifest.map(String).includes(memberId)) {
    throw coded("tax_workspace_sparse_overlay_baseline_invalid");
  }
  return Object.freeze({
    id: memberId, source: "projection_baseline_fallback", scope: "matrix", categoryKey, month, treatment,
    questionGroupIds: Object.freeze(questionGroupIds),
  });
}

function ensureIdentityPartition(partitions, key) {
  if (!partitions || typeof partitions !== "object" || !key) throw coded("tax_workspace_sparse_overlay_baseline_invalid");
  if (partitions[key] === undefined) partitions[key] = [];
  if (!Array.isArray(partitions[key])) throw coded("tax_workspace_sparse_overlay_baseline_invalid");
  return partitions[key];
}

function emptyMatrixMonth() {
  return { transactionCount: 0, identityManifest: [], bookExpenseAmount: 0, deductibleAmount: 0,
    needsReviewAmount: 0, needsInputGrossExpense: 0, needsTaxReviewGrossExpense: 0,
    estimatedTransactionCount: 0, reviewedTransactionCount: 0, needsInputTransactionCount: 0,
    estimatedDeductibleAmount: 0, reviewedDeductibleAmount: 0 };
}

function uniqueMembershipKey(partitions, id, code) {
  const keys = Object.entries(partitions || {}).filter(([, ids]) => Array.isArray(ids) && ids.map(String).includes(String(id))).map(([key]) => key);
  if (keys.length !== 1) throw coded(code);
  return keys[0];
}
function addUnique(values, id) { if (!values.includes(id)) values.push(id); values.sort(); }
function refreshIdentityFingerprints(payload) {
  const evidence = payload.identityEvidence;
  const questionCovered = sortedUnique(Object.values(evidence.questionGroups || {}).flat());
  payload.identityFingerprints = {
    evaluated: setFingerprint(evidence.evaluated), matrixIncluded: setFingerprint(evidence.matrixIncluded),
    outsideDeductions: setFingerprint(evidence.outsideDeductions), estimated: setFingerprint(evidence.treatments.estimated),
    reviewed: setFingerprint(evidence.treatments.reviewed), needsInput: setFingerprint(evidence.treatments.needs_input),
    questionCovered: setFingerprint(questionCovered),
  };
}

function emitSparseOverlayMetric({ metricLogger, requestId, record, missingIds, extraIds, evidence }) {
  try {
    const treatmentCounts = Object.fromEntries(Object.entries(evidence.treatments || {}).map(([key, ids]) =>
      [key, ids.filter((id) => missingIds.has(String(id))).length]));
    metricLogger?.("tax_workspace_sparse_live_overlay", {
      event: "tax_workspace_sparse_live_overlay", requestId: safeDiagnosticText(requestId),
      projectionId: safeDiagnosticText(record?.id), missingOverlayCount: missingIds.size,
      extraOverlayCount: extraIds.size, ambiguousCount: 0, missingTreatmentCounts: treatmentCounts,
      missingFingerprint: setFingerprint([...missingIds]), extraFingerprint: setFingerprint([...extraIds]),
    });
  } catch {
    // Metrics must never affect the read model.
  }
}

function emitPopulationMismatchDiagnostic(input) {
  try {
    input.diagnosticLogger?.("tax_workspace_live_population_mismatch_diagnostic", buildPopulationMismatchDiagnostic(input));
  } catch {
    // Diagnostics must never replace or mask the authoritative fail-closed error.
  }
}

export function buildPopulationMismatchDiagnostic({ requestId, record, evidence = {}, liveRows = [] } = {}) {
  try {
    const projected = inspectCanonicalValues(evidence.evaluated);
    const matrix = inspectCanonicalValues(evidence.matrixIncluded);
    const outside = inspectCanonicalValues(evidence.outsideDeductions);
    const live = inspectLiveRows(liveRows);
    const intersection = setIntersection(projected.distinct, live.distinct);
    const missing = setDifference(projected.distinct, live.distinct);
    const extra = setDifference(live.distinct, projected.distinct);
    const matrixMissing = setDifference(matrix.distinct, live.distinct);
    const outsideMissing = setDifference(outside.distinct, live.distinct);
    const duplicateAuthority = duplicateAuthorityCounts(live.rowsById, projected.distinct);
    return {
      event: "tax_workspace_live_population_mismatch_diagnostic",
      requestId: safeDiagnosticText(requestId),
      projectionId: safeDiagnosticText(record?.id),
      projectionVersion: safeDiagnosticText(record?.projection_version || record?.projection_data?.projectionVersion),
      projectionFormulaVersion: safeDiagnosticText(record?.formula_version || record?.projection_data?.formulaVersion),
      projectionEvaluatedRawCount: projected.rawCount,
      projectionEvaluatedDistinctCanonicalIdCount: projected.distinct.size,
      projectionMatrixRawCount: matrix.rawCount,
      projectionMatrixDistinctCount: matrix.distinct.size,
      projectionOutsideDeductionsRawCount: outside.rawCount,
      projectionOutsideDeductionsDistinctCount: outside.distinct.size,
      projectionNullMalformedIdentifierCount: projected.nullCount,
      projectionDuplicateIdentifierCount: projected.duplicateCount,
      liveRawRowCount: live.rawCount,
      liveCanonicalDistinctIdCount: live.distinct.size,
      liveNullMalformedIdentifierCount: live.nullCount,
      liveDuplicateIdentifierCount: live.duplicateIdCount,
      liveDuplicateExcessRowCount: live.duplicateExcessRowCount,
      liveActiveCurrentCount: live.activeCount,
      liveSupersededHistoryCount: live.supersededCount,
      liveCountByTreatmentStatus: live.byTreatment,
      liveCountByAuthority: live.byAuthority,
      liveCountBySource: live.bySource,
      intersectionDistinctCount: intersection.size,
      projectionIdsMissingFromLiveCount: missing.size,
      projectionMatrixIdsMissingFromLiveCount: matrixMissing.size,
      projectionOutsideDeductionsIdsMissingFromLiveCount: outsideMissing.size,
      liveIdsOutsideProjectionCount: extra.size,
      projectionMembersWithMultipleEquallyAuthoritativeCurrentRowsCount: duplicateAuthority.ambiguous,
      projectionMembersResolvedByNormalAuthorityPrecedenceCount: duplicateAuthority.resolved,
      phoneBillProjectionMembersCurrentlyReviewedCount: live.phoneBillReviewedProjectionIds(projected.distinct).size,
      canonicalKeySourceCounts: live.keySources,
      populationMismatchReason: populationMismatchReason({ projected, live, missing, extra, matrixMissing, outsideMissing, duplicateAuthority }),
      fingerprints: {
        projectionEvaluated: setFingerprint([...projected.distinct]),
        projectionMatrix: setFingerprint([...matrix.distinct]),
        projectionOutside: setFingerprint([...outside.distinct]),
        liveDistinct: setFingerprint([...live.distinct]),
        intersection: setFingerprint([...intersection]),
        missing: setFingerprint([...missing]),
        extra: setFingerprint([...extra]),
      },
    };
  } catch {
    // Keep the builder itself total even when diagnostic inputs contain hostile getters.
    return emptyPopulationMismatchDiagnostic(null, null);
  }
}

function inspectCanonicalValues(values) {
  const input = Array.isArray(values) ? values : [];
  const counts = new Map();
  let nullCount = 0;
  for (const value of input) {
    const id = canonicalIdentifier(value);
    if (!id) { nullCount += 1; continue; }
    counts.set(id, (counts.get(id) || 0) + 1);
  }
  return {
    rawCount: input.length,
    distinct: new Set(counts.keys()),
    nullCount,
    duplicateCount: [...counts.values()].filter((count) => count > 1).length,
  };
}

function inspectLiveRows(rows) {
  const input = Array.isArray(rows) ? rows : [];
  const rowsById = new Map();
  const keySources = emptyKeySourceCounts();
  const byTreatment = emptyEnumCounts(TREATMENT_STATUS_VALUES);
  const byAuthority = emptyEnumCounts(AUTHORITY_STATUS_VALUES);
  const bySource = emptyEnumCounts(CLASSIFICATION_SOURCE_VALUES);
  let nullCount = 0;
  let activeCount = 0;
  let supersededCount = 0;
  for (const candidate of input) {
    const row = candidate && typeof candidate === "object" && !Array.isArray(candidate) ? candidate : {};
    const key = liveCanonicalKey(row);
    keySources[key.source] += 1;
    incrementSafeEnum(byTreatment, row.deductibility_status, TREATMENT_STATUS_VALUES);
    incrementSafeEnum(byAuthority, row.classification_status, AUTHORITY_STATUS_VALUES);
    incrementSafeEnum(bySource, row.source || row.classification_source, CLASSIFICATION_SOURCE_VALUES);
    if (isHistoricalRow(row)) supersededCount += 1;
    else activeCount += 1;
    if (!key.id) { nullCount += 1; continue; }
    const matching = rowsById.get(key.id) || [];
    matching.push(row);
    rowsById.set(key.id, matching);
  }
  const duplicateCounts = [...rowsById.values()].map((matching) => matching.length).filter((count) => count > 1);
  const phoneBillReviewedIds = new Set([...rowsById].filter(([, matching]) => matching.some(isReviewedPhoneBillRow)).map(([id]) => id));
  return {
    rawCount: input.length,
    distinct: new Set(rowsById.keys()),
    nullCount,
    duplicateIdCount: duplicateCounts.length,
    duplicateExcessRowCount: duplicateCounts.reduce((sum, count) => sum + count - 1, 0),
    activeCount,
    supersededCount,
    byTreatment,
    byAuthority,
    bySource,
    keySources,
    rowsById,
    phoneBillReviewedProjectionIds(projected) { return setIntersection(phoneBillReviewedIds, projected); },
  };
}

const TREATMENT_STATUS_VALUES = Object.freeze([
  "fully_deductible", "partially_deductible", "nondeductible", "capitalizable",
  "balance_sheet", "needs_review", "not_yet_determined", "excluded",
]);
const AUTHORITY_STATUS_VALUES = Object.freeze([
  "auto_classified", "needs_review", "needs_tax_review", "user_confirmed",
  "bizzi_operator_confirmed", "cpa_confirmed", "excluded",
]);
const CLASSIFICATION_SOURCE_VALUES = Object.freeze([
  "rule_engine", "user", "cpa", "bizzi_operator", "system", "manual", "imported",
]);

function emptyEnumCounts(allowed) { return Object.fromEntries([...allowed, "unknown"].map((value) => [value, 0])); }
function incrementSafeEnum(counts, raw, allowed) {
  const value = String(raw || "").trim().toLowerCase();
  counts[allowed.includes(value) ? value : "unknown"] += 1;
}
function emptyKeySourceCounts() {
  return { transaction_id: 0, source_transaction_id: 0, qbo_transaction_id: 0, another_established_field: 0, missing_key: 0 };
}
function liveCanonicalKey(row) {
  const candidates = [
    ["transaction_id", row.transaction_id],
    ["source_transaction_id", row.source_transaction_id],
    ["qbo_transaction_id", row.qbo_transaction_id ?? row.source_qbo_txn_id],
    ["another_established_field", row.transactionId],
  ];
  for (const [source, value] of candidates) {
    const id = canonicalIdentifier(value);
    if (id) return { id, source };
  }
  return { id: null, source: "missing_key" };
}
function canonicalIdentifier(value) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const text = String(value).trim();
  return text && text.length <= 500 ? text : null;
}
function isHistoricalRow(row) {
  const metadata = row.metadata && typeof row.metadata === "object" ? row.metadata : {};
  return row.is_current === false || Boolean(row.superseded_at || metadata.superseded_at || metadata.neutralized_at);
}
function isReviewedPhoneBillRow(row) {
  const account = String(row.source_qbo_account_name || row.metadata?.source_qbo_account_name || "").trim().toLowerCase();
  return account === "phone bill" && ["user_confirmed", "bizzi_operator_confirmed", "cpa_confirmed"].includes(String(row.classification_status || "").toLowerCase());
}
function setIntersection(left, right) { return new Set([...left].filter((id) => right.has(id))); }
function setDifference(left, right) { return new Set([...left].filter((id) => !right.has(id))); }

function duplicateAuthorityCounts(rowsById, projected) {
  let ambiguous = 0;
  let resolved = 0;
  for (const [id, rows] of rowsById) {
    if (!projected.has(id)) continue;
    const current = rows.filter((row) => !isHistoricalRow(row));
    if (current.length < 2) continue;
    const ranks = current.map(authorityRank);
    const maximum = Math.max(...ranks);
    if (ranks.filter((rank) => rank === maximum).length > 1) ambiguous += 1;
    else resolved += 1;
  }
  return { ambiguous, resolved };
}
function authorityRank(row) {
  return ({ cpa_confirmed: 5, bizzi_operator_confirmed: 4, user_confirmed: 3, excluded: 3, auto_classified: 2, needs_tax_review: 1, needs_review: 1 })[String(row.classification_status || "").toLowerCase()] || 0;
}
function populationMismatchReason({ projected, live, missing, extra, matrixMissing, outsideMissing, duplicateAuthority }) {
  if (duplicateAuthority.ambiguous) return "genuinely_ambiguous_current_rows";
  if (live.supersededCount && live.duplicateIdCount) return "historical_duplicate_revisions";
  if (live.keySources.source_transaction_id || live.keySources.qbo_transaction_id || live.keySources.another_established_field || live.keySources.missing_key || projected.nullCount) return "canonical_identifier_mismatch";
  if (matrixMissing.size) return "missing_overlay_eligible_matrix_members";
  if (outsideMissing.size && !matrixMissing.size && !extra.size) return "intentionally_absent_outside_deduction_live_rows";
  if (extra.size && !missing.size) return "harmless_extra_live_rows";
  return "exact_population_equality_failure";
}
function safeDiagnosticText(value) {
  const text = typeof value === "string" || typeof value === "number" ? String(value).trim() : "";
  return text ? text.slice(0, 200) : null;
}
function emptyPopulationMismatchDiagnostic(requestId, record) {
  const emptyFingerprint = setFingerprint([]);
  return {
    event: "tax_workspace_live_population_mismatch_diagnostic",
    requestId: safeDiagnosticText(requestId),
    projectionId: safeDiagnosticText(record?.id),
    projectionVersion: safeDiagnosticText(record?.projection_version || record?.projection_data?.projectionVersion),
    projectionFormulaVersion: safeDiagnosticText(record?.formula_version || record?.projection_data?.formulaVersion),
    projectionEvaluatedRawCount: 0, projectionEvaluatedDistinctCanonicalIdCount: 0,
    projectionMatrixRawCount: 0, projectionMatrixDistinctCount: 0,
    projectionOutsideDeductionsRawCount: 0, projectionOutsideDeductionsDistinctCount: 0,
    projectionNullMalformedIdentifierCount: 0, projectionDuplicateIdentifierCount: 0,
    liveRawRowCount: 0, liveCanonicalDistinctIdCount: 0, liveNullMalformedIdentifierCount: 0,
    liveDuplicateIdentifierCount: 0, liveDuplicateExcessRowCount: 0,
    liveActiveCurrentCount: 0, liveSupersededHistoryCount: 0,
    liveCountByTreatmentStatus: emptyEnumCounts(TREATMENT_STATUS_VALUES),
    liveCountByAuthority: emptyEnumCounts(AUTHORITY_STATUS_VALUES),
    liveCountBySource: emptyEnumCounts(CLASSIFICATION_SOURCE_VALUES),
    intersectionDistinctCount: 0, projectionIdsMissingFromLiveCount: 0,
    projectionMatrixIdsMissingFromLiveCount: 0, projectionOutsideDeductionsIdsMissingFromLiveCount: 0,
    liveIdsOutsideProjectionCount: 0,
    projectionMembersWithMultipleEquallyAuthoritativeCurrentRowsCount: 0,
    projectionMembersResolvedByNormalAuthorityPrecedenceCount: 0,
    phoneBillProjectionMembersCurrentlyReviewedCount: 0,
    canonicalKeySourceCounts: emptyKeySourceCounts(),
    populationMismatchReason: "diagnostic_generation_failed",
    fingerprints: {
      projectionEvaluated: emptyFingerprint, projectionMatrix: emptyFingerprint,
      projectionOutside: emptyFingerprint, liveDistinct: emptyFingerprint,
      intersection: emptyFingerprint, missing: emptyFingerprint, extra: emptyFingerprint,
    },
  };
}

async function timedWorkspaceStage(name, onStage, work) {
  const startedAt = Date.now();
  try { return await work(); }
  finally { onStage?.(name, Date.now() - startedAt); }
}

async function buildCurrentTaxWorkspacePayload({ supabase, businessId, taxYear, asOfDate, baselineEvaluatedIds = null } = {}) {
  if (!supabase || !businessId || !Number.isInteger(Number(taxYear))) throw coded("invalid_tax_workspace_scope");
  const allSourceRows = await listTaxPostingSourceRows({ supabase, businessId, taxYear: Number(taxYear) });
  const baseline = baselineEvaluatedIds ? requiredUniqueSet(baselineEvaluatedIds, "tax_workspace_evaluated_identity_invalid") : null;
  const sourceRows = baseline ? allSourceRows.filter((row) => baseline.has(String(row.transactionId))) : allSourceRows;
  if (baseline && (sourceRows.length !== baseline.size || sourceRows.some((row) => !baseline.has(String(row.transactionId))))) {
    throw coded("tax_workspace_live_population_mismatch");
  }
  const overview = await getDeductionsOverview({ supabase, businessId, taxYear: Number(taxYear), asOfDate, authoritativeSourceRows: sourceRows });
  const allRows = await loadRows({ supabase, businessId, taxYear: Number(taxYear), asOfDate });
  const rows = baseline ? allRows.filter((row) => baseline.has(String(row.transactionId))) : allRows;
  const classificationPage = await listTaxClassifications({ supabase, businessId, taxYear: Number(taxYear), limit: 10_000 });
  const classificationById = new Map((classificationPage.rows || []).map((row) => [String(row.transaction_id), row]));
  const scopeById = new Map(sourceRows.map((row) => [String(row.transactionId), row.taxScopeDisposition]));
  const detailById = new Map(rows.map((row) => [String(row.transactionId), row]));
  const mapped = sourceRows.filter((row) => row.taxScopeDisposition).map((sourceRow) => {
    const row = detailById.get(String(sourceRow.transactionId)) || sourceRow;
    const classification = classificationById.get(String(row.transactionId));
    return mapDeductionTransactionRow({
      ...row,
      metadata: classification?.metadata || row.metadata,
      userOverride: classification?.user_override ?? row.userOverride,
      cpaOverride: classification?.cpa_override ?? row.cpaOverride,
      ruleVersion: row.ruleVersion || classification?.rule_version || classification?.metadata?.rule_version || null,
      matchedRuleCode: row.matchedRuleCode || classification?.rule_code || null,
      taxScopeDisposition: scopeById.get(String(row.transactionId)) || sourceRow.taxScopeDisposition || null,
    });
  });
  const vehicleDeductions = await listVehicleDeductionWorkflows({ supabase, businessId, taxYear: Number(taxYear) });
  const lifecycle = buildTaxDeductionsLifecycleProjection({ rows: attachVehicleElectionEvidence(mapped, { businessId, taxYear, workflows: vehicleDeductions }), businessId, taxYear: Number(taxYear) });
  if (!lifecycle.conservation.isConserved) throw coded("tax_workspace_identity_not_conserved");
  const sourceFingerprint = fingerprint({ overview, rows, sourceRows, classificationRows: classificationPage.rows || [], vehicleDeductions });
  const generatedAt = overview.meta?.generatedAt || new Date().toISOString();
  const payload = buildPayload({ overview, lifecycle, businessId, taxYear: Number(taxYear), sourceFingerprint, generatedAt, vehicleDeductions });
  validatePayload(payload);
  if (baseline && !sameSet(new Set(payload.identityEvidence.evaluated), baseline)) throw coded("tax_workspace_live_population_mismatch");
  return payload;
}

/** Valid read-only bootstrap: never persists a false zero over real source data. */
export function emptyTaxWorkspaceRecord({ businessId, taxYear, projectionVersion = TAX_WORKSPACE_PROJECTION_VERSION }) {
  const year = Number(taxYear);
  if (!businessId || !Number.isInteger(year) || year < 2000 || year > 2100) throw coded("invalid_tax_workspace_scope");
  const sourceFingerprint = createHash("sha256").update(`tax-empty:${businessId}:${year}:${projectionVersion}`).digest("hex");
  const id = `${sourceFingerprint.slice(0,8)}-${sourceFingerprint.slice(8,12)}-5${sourceFingerprint.slice(13,16)}-a${sourceFingerprint.slice(17,20)}-${sourceFingerprint.slice(20,32)}`;
  const generatedAt = new Date().toISOString();
  const lifecycle = buildTaxDeductionsLifecycleProjection({ rows: [], businessId, taxYear: year });
  const payload = buildPayload({ overview: { projection: { completeness: "complete" }, warnings: [] }, lifecycle,
    businessId, taxYear: year, sourceFingerprint, generatedAt });
  validatePayload(payload);
  payload.initialization = { state: "not_initialized", canImportHistory: true };
  payload.projectionVersion = projectionVersion;
  return { id, business_id: businessId, tax_year: year, projection_version: projectionVersion,
    formula_version: payload.formulaVersion, source_fingerprint: sourceFingerprint, generated_at: generatedAt,
    projection_data: payload, empty_bootstrap: true };
}

export async function getLatestTaxWorkspaceProjection({ supabase, businessId, taxYear, projectionVersion = TAX_WORKSPACE_PROJECTION_VERSION } = {}) {
  if (supabase.store) {
    const rows = (supabase.store.tax_workspace_projections || []).filter((row) => row.business_id === businessId && Number(row.tax_year) === Number(taxYear) && row.projection_version === projectionVersion && row.status === "complete");
    return rows.sort((a,b) => String(b.generated_at).localeCompare(String(a.generated_at)))[0] || null;
  }
  const { data, error } = await supabase.from("tax_workspace_projections").select("id,business_id,tax_year,projection_version,formula_version,source_fingerprint,status,completeness,projection_data,generated_at,created_at").eq("business_id", businessId).eq("tax_year", Number(taxYear)).eq("projection_version", projectionVersion).eq("status", "complete").order("generated_at", { ascending: false }).limit(1).maybeSingle();
  if (error) throw error;
  return data || null;
}

export async function getTaxWorkspaceRefreshState({ supabase, businessId, taxYear } = {}) {
  const scopes = [
    ["tax_workspace_projection_requests", ["pending", "processing", "failed"]],
    ["tax_history_import_requests", ["pending", "processing"]],
    ["tax_classification_runs", ["queued", "running"]],
  ];
  if (supabase.store) return scopes.some(([table, statuses]) => (supabase.store[table] || [])
    .some(row => row.business_id === businessId && Number(row.tax_year) === Number(taxYear) && statuses.includes(row.status))) ? "refreshing" : "complete";
  const states = await Promise.all(scopes.map(async ([table, statuses]) => {
    const { data, error } = await supabase.from(table).select("status").eq("business_id", businessId).eq("tax_year", Number(taxYear)).in("status", statuses).limit(1);
    if (error) throw error;
    return Boolean(data?.length);
  }));
  return states.some(Boolean) ? "refreshing" : "complete";
}

export async function enqueueTaxWorkspaceProjection({ supabase, businessId, taxYear, reason, requestKey = null } = {}) {
  const key = requestKey || `${businessId}:${taxYear}:${reason}:${randomUUID()}`;
  const row = { business_id: businessId, tax_year: Number(taxYear), request_key: key, reason: String(reason).slice(0,80), status: "pending", process_after: new Date().toISOString() };
  if (supabase.store) {
    supabase.store.tax_workspace_projection_requests ||= [];
    const existing = supabase.store.tax_workspace_projection_requests.find((item) => item.request_key === key);
    if (existing) return existing;
    row.id = randomUUID(); row.attempt_count = 0; row.max_attempts = 5; row.created_at = row.process_after; row.updated_at = row.process_after;
    supabase.store.tax_workspace_projection_requests.push(row); return row;
  }
  const { error } = await supabase.from("tax_workspace_projection_requests").upsert(row, { onConflict: "request_key", ignoreDuplicates: true });
  if (error) throw error;
  const { data, error: readError } = await supabase.from("tax_workspace_projection_requests").select("id,business_id,tax_year,request_key,reason,status,process_after,projection_id").eq("request_key", key).maybeSingle();
  if (readError) throw readError;
  return data;
}

function buildPayload({ overview, lifecycle, businessId, taxYear, sourceFingerprint, generatedAt, vehicleDeductions = null }) {
  const entries = lifecycle.entries || [];
  const evaluatedIds = entries.map((entry) => entry.id);
  const matrixEntries = entries.filter((entry) => entryScope(entry) === "expense_cogs_in_matrix");
  const outsideEntries = entries.filter((entry) => entryScope(entry) !== "expense_cogs_in_matrix");
  const treatmentEntries = {
    estimated: matrixEntries.filter((entry) => [TAX_DEDUCTIONS_LIFECYCLE_OUTCOMES.STANDARD_RULE_APPLIED, TAX_DEDUCTIONS_LIFECYCLE_OUTCOMES.STANDARD_RULE_ESTIMATED_NO_ACTION].includes(entry.outcome)),
    reviewed: matrixEntries.filter((entry) => [TAX_DEDUCTIONS_LIFECYCLE_OUTCOMES.REVIEWED, TAX_DEDUCTIONS_LIFECYCLE_OUTCOMES.EXCLUDED].includes(entry.outcome)),
    needs_input: matrixEntries.filter((entry) => ![TAX_DEDUCTIONS_LIFECYCLE_OUTCOMES.STANDARD_RULE_APPLIED, TAX_DEDUCTIONS_LIFECYCLE_OUTCOMES.STANDARD_RULE_ESTIMATED_NO_ACTION, TAX_DEDUCTIONS_LIFECYCLE_OUTCOMES.REVIEWED, TAX_DEDUCTIONS_LIFECYCLE_OUTCOMES.EXCLUDED].includes(entry.outcome)),
  };
  const matrix = buildIdentityMatrix(matrixEntries, taxYear);
  const questionGroups = lifecycle.activeDecisionGroups.slice(0, MAX_QUESTIONS).map((group) => ({
    id: group.id, decisionType: group.decisionType, resolutionFacts: group.resolutionFacts, resolutionTitle: group.resolutionTitle, qboAccountId: group.qboAccountId,
    qboAccountName: group.qboAccountName, semanticFingerprint: group.semanticFingerprint,
    semanticManifest: group.semanticManifest, ruleVersions: group.ruleVersions,
    transactionCount: group.transactionCount, actionableTransactionCount: group.actionableTransactionCount,
    months: group.months, actionableGrossAmountCents: group.actionableGrossAmountCents,
    actionableEstimatedDeductibleAmountCents: group.actionableEstimatedDeductibleAmountCents, state: group.state,
  }));
  const questionMemberships = Object.fromEntries(lifecycle.activeDecisionGroups.slice(0, MAX_QUESTIONS).map((group) => [group.id, sortedUnique(group.stableTransactionIds?.actionable || [])]));
  const questionMembershipSum = Object.values(questionMemberships).reduce((sum, ids) => sum + ids.length, 0);
  const questionUnion = sortedUnique(Object.values(questionMemberships).flat());
  const actionOwnerCounts = Object.fromEntries(matrixEntries.reduce((counts, entry) => counts.set(entry.actionOwner, (counts.get(entry.actionOwner) || 0) + 1), new Map()));
  const postedTransactionDeductionAmount = round(matrix.reduce((sum, row) => sum + Object.values(row.months).reduce((monthSum, month) => monthSum + month.deductibleAmount, 0), 0));
  const vehicleMileageDeductionAmount = round((vehicleDeductions?.vehicles || []).reduce((sum, vehicle) => sum + Number(vehicle?.mileage?.deductionAmount || 0), 0));
  const vehicleWorkflows = vehicleDeductions?.vehicles || [];
  const gasContext = buildGasContext(matrixEntries, { taxYear, rates: vehicleDeductions?.rates || [], vehicles: vehicleWorkflows });
  let allocatedMileageCents = 0;
  for (const vehicle of vehicleWorkflows.filter(v => v.election?.method === "standard_mileage")) {
    const allocation = vehicle.mileage?.monthlyAllocation;
    if (allocation && !sameMoney(vehicle.mileage.deductionAmount, Number(allocation.allocatedDeductionAmount || 0) + Number(allocation.unallocatedDeductionAmount || 0))) throw coded("tax_workspace_mileage_reconciliation_failed");
    if (!vehicle.mileage?.entryCount && !Number(vehicle.mileage?.deductionAmount)) continue;
    let category = matrix.find(row => row.categoryKey === "vehicle_expense");
    if (!category) { category = { categoryKey: "vehicle_expense", categoryLabel: "Vehicle Expense", transactionCount: 0, identityManifest: [], months: {} }; matrix.push(category); }
    category.mileageAnnualDeductionAmount = round(Number(category.mileageAnnualDeductionAmount || 0) + Number(vehicle.mileage.deductionAmount || 0));
    category.mileageUnallocatedDeductionAmount = round(Number(category.mileageUnallocatedDeductionAmount || 0) + Number(allocation?.unallocatedDeductionAmount ?? vehicle.mileage.deductionAmount ?? 0));
    for (const [month, value] of Object.entries(allocation?.months || {})) {
      if (!month.startsWith(`${taxYear}-`)) throw coded("tax_workspace_mileage_year_mismatch");
      const cell = category.months[month] ||= aggregateMonth([]);
      cell.mileageDeductionAmount = round(Number(cell.mileageDeductionAmount || 0) + Number(value.deductionAmount));
      cell.mileageBusinessMiles = round(Number(cell.mileageBusinessMiles || 0) + Number(value.businessMiles));
      cell.mileageSource = "saved_vehicle_mileage";
      cell.mileageLabel = "Estimated mileage deduction";
      allocatedMileageCents += Math.round(Number(value.deductionAmount) * 100);
    }
  }

  const nonTransactionTasks = vehicleWorkflows
    .filter((vehicle) => vehicle?.election?.method === "standard_mileage" && vehicle?.mileage?.status === "needed")
    .map((vehicle) => ({ kind: "business_mileage", vehicleId: vehicle.id, label: vehicle.displayName, status: "needs_input" }));
  const legacyStandardMileageCount = matrixEntries.filter((entry) => String(entry?.row?.taxTreatment || entry?.row?.tax_treatment || "") === "vehicle_standard_mileage_no_separate_gas").length;
  if (legacyStandardMileageCount > 0 && !vehicleWorkflows.some((vehicle) => vehicle?.election?.method === "standard_mileage")) {
    nonTransactionTasks.push({ kind: "vehicle_setup", status: "needs_input", legacyTransactionCount: legacyStandardMileageCount });
  }
  return {
    canonicalBusinessId: businessId, taxYear, projectionVersion: TAX_WORKSPACE_PROJECTION_VERSION,
    formulaVersion: TAX_WORKSPACE_FORMULA_VERSION, sourceFingerprint, status: "complete",
    amountContractVersion: TAX_WORKSPACE_AMOUNT_CONTRACT_VERSION,
    completeness: overview.projection?.completeness || "partial", generatedAt, refreshedAt: generatedAt,
    estimatedDeductibleAmount: round(postedTransactionDeductionAmount + vehicleMileageDeductionAmount),
    postedTransactionDeductionAmount,
    vehicleMileageDeductionAmount,
    monthlyAllocatedMileageDeductionAmount: allocatedMileageCents / 100,
    gasContext,
    otherNonTransactionDeductionAmount: 0,
    vehicleDeductions: vehicleDeductions || { contractVersion: "vehicle-deduction-v1", taxYear, rates: [], vehicles: [] },
    nonTransactionTasks,
    evaluatedTransactionCount: evaluatedIds.length, matrixIncludedCount: matrixEntries.length,
    outsideDeductionsCount: outsideEntries.length,
    treatmentCounts: Object.fromEntries(Object.entries(treatmentEntries).map(([key, value]) => [key, value.length])),
    actionOwnerCounts,
    matrix,
    ruleCoverage: buildMatrixRuleCoverage(matrixEntries),
    resolutionWorkflows: { transactionCount: treatmentEntries.needs_input.filter(entry => !questionUnion.includes(entry.id)).length, label: "Review remaining transactions in All transactions" },
    questionGroupCount: questionGroups.length,
    questionMembershipSum,
    questionCoveredUniqueCount: questionUnion.length,
    questionMembershipOverlapCount: questionMembershipSum - questionUnion.length,
    questionGroups,
    identityFingerprints: {
      evaluated: setFingerprint(evaluatedIds), matrixIncluded: setFingerprint(matrixEntries.map((entry) => entry.id)),
      outsideDeductions: setFingerprint(outsideEntries.map((entry) => entry.id)),
      estimated: setFingerprint(treatmentEntries.estimated.map((entry) => entry.id)), reviewed: setFingerprint(treatmentEntries.reviewed.map((entry) => entry.id)),
      needsInput: setFingerprint(treatmentEntries.needs_input.map((entry) => entry.id)), questionCovered: setFingerprint(questionUnion),
    },
    identityEvidence: {
      evaluated: sortedUnique(evaluatedIds), matrixIncluded: sortedUnique(matrixEntries.map((entry) => entry.id)), outsideDeductions: sortedUnique(outsideEntries.map((entry) => entry.id)),
      treatments: Object.fromEntries(Object.entries(treatmentEntries).map(([key, value]) => [key, sortedUnique(value.map((entry) => entry.id))])),
      categories: Object.fromEntries(matrix.map((row) => [row.categoryKey, row.identityManifest])),
      months: monthIdentityEvidence(matrixEntries, taxYear), questionGroups: questionMemberships,
    },
    limitations: ["Preliminary bookkeeping estimate—not a tax return.", "Items needing more information are excluded until reviewed."],
    warnings: (overview.warnings || []).slice(0, 25).map((warning) => ({ code: warning.code || "tax_workspace_warning", severity: warning.severity || "low", message: String(warning.message || "Tax workspace warning.").slice(0,300) })),
  };
}

function buildIdentityMatrix(entries, taxYear) {
  const categories = new Map();
  for (const entry of entries) {
    const row = entry.row || {};
    const categoryKey = String(row.taxCategory || row.tax_category || "needs_review");
    if (categoryKey.toLowerCase() === "income") throw coded("tax_workspace_outside_identity_in_matrix");
    const category = categories.get(categoryKey) || { categoryKey, categoryLabel: row.taxCategoryLabel || title(categoryKey), entries: [], months: new Map() };
    const month = String(row.date || row.transactionDate || row.transaction_date || "").slice(0, 7);
    if (!new RegExp(`^${taxYear}-\\d{2}$`).test(month)) throw coded("tax_workspace_matrix_month_missing");
    category.entries.push(entry);
    const bucket = category.months.get(month) || [];
    bucket.push(entry); category.months.set(month, bucket); categories.set(categoryKey, category);
  }
  return [...categories.values()].sort((a,b)=>a.categoryLabel.localeCompare(b.categoryLabel)).map((category) => ({
    categoryKey: category.categoryKey, categoryLabel: category.categoryLabel, transactionCount: category.entries.length,
    identityManifest: sortedUnique(category.entries.map((entry) => entry.id)),
    months: Object.fromEntries([...category.months.entries()].sort(([a],[b])=>a.localeCompare(b)).map(([month, monthEntries]) => [month, aggregateMonth(monthEntries)])),
  }));
}

function aggregateMonth(entries) {
  const treatment = entries.reduce((totals, entry) => {
    const bucket = treatmentBucket(entry);
    totals[`${bucket}TransactionCount`] += 1;
    const grossExpenseAmount = signedExpenseAmount(entry?.row);
    totals.bookExpenseAmount += grossExpenseAmount;
    if (bucket === "needsInput") totals.needsInputGrossExpense += grossExpenseAmount;
    else totals[`${bucket}DeductibleAmount`] += signedDeductibleAmount(entry?.row, grossExpenseAmount);
    return totals;
  }, {
    estimatedTransactionCount: 0, reviewedTransactionCount: 0, needsInputTransactionCount: 0,
    estimatedDeductibleAmount: 0, reviewedDeductibleAmount: 0,
    bookExpenseAmount: 0, needsInputGrossExpense: 0,
  });
  const deductibleAmount = round(treatment.estimatedDeductibleAmount + treatment.reviewedDeductibleAmount);
  const reviewedRows = entries.filter((entry) => treatmentBucket(entry) === "reviewed").map((entry) => entry.row);
  const labels = [...new Set(reviewedRows.filter(isVehicleExpenseRow).map(vehicleTreatmentProvenanceLabel))];
  const reviewedTreatmentLabel = reviewedRows.length && reviewedRows.every(isVehicleExpenseRow)
    ? labels.length === 1 ? labels[0] : "Reviewed — mixed vehicle treatments"
    : null;
  const standardMileageTransactionCount = reviewedRows.filter((row) => vehicleTreatmentProvenanceLabel(row) === "Reviewed — covered by standard mileage").length;
  return {
    vehicleElectionEvidenceVersion: "persisted-election-v1",
    confirmedMileageMembers: reviewedRows.filter(row => hasConfirmedVehicleElection(row, "standard_mileage")).map(row => ({ businessId: row.businessId, taxYear: row.taxYear, vehicleId: row.vehicleId, date: row.date, vehicleElectionEvidence: row.vehicleElectionEvidence })),
    reviewedTreatmentLabel, standardMileageTransactionCount,
    transactionCount: entries.length,
    identityManifest: sortedUnique(entries.map((entry) => entry.id)),
    bookExpenseAmount: round(treatment.bookExpenseAmount),
    deductibleAmount,
    needsReviewAmount: round(treatment.needsInputGrossExpense),
    needsInputGrossExpense: round(treatment.needsInputGrossExpense),
    needsTaxReviewGrossExpense: 0,
    ...Object.fromEntries(Object.entries(treatment).map(([key, value]) => [key, key.endsWith("Amount") ? round(value) : value])),
  };
}

function signedExpenseAmount(row = {}) {
  const signed = nullableAmount(row.signedAmount ?? row.signed_amount);
  if (signed != null) return -signed;
  return Number(row.amount ?? row.absoluteAmount ?? row.absolute_amount ?? 0) || 0;
}

function signedDeductibleAmount(row = {}, grossExpenseAmount = signedExpenseAmount(row)) {
  const amount = nullableAmount(row.deductibleAmount ?? row.deductible_amount);
  if (amount == null) return 0;
  if (grossExpenseAmount === 0) return 0;
  return Math.abs(amount) * Math.sign(grossExpenseAmount);
}

function nullableAmount(value) {
  if (value == null || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function treatmentBucket(entry) {
  if (vehicleMethodNeedsConfirmation(entry?.row)) return "needsInput";
  if ([TAX_DEDUCTIONS_LIFECYCLE_OUTCOMES.STANDARD_RULE_APPLIED, TAX_DEDUCTIONS_LIFECYCLE_OUTCOMES.STANDARD_RULE_ESTIMATED_NO_ACTION].includes(entry?.outcome)) return "estimated";
  if ([TAX_DEDUCTIONS_LIFECYCLE_OUTCOMES.REVIEWED, TAX_DEDUCTIONS_LIFECYCLE_OUTCOMES.EXCLUDED].includes(entry?.outcome)) return "reviewed";
  return "needsInput";
}

function monthIdentityEvidence(entries, taxYear) {
  return Object.fromEntries(Array.from({length:12},(_,index)=>`${taxYear}-${String(index+1).padStart(2,"0")}`).map((month)=>[month,sortedUnique(entries.filter((entry)=>String(entry.row?.date||entry.row?.transactionDate||entry.row?.transaction_date||"").slice(0,7)===month).map((entry)=>entry.id))]));
}

function sortedUnique(ids) { return [...new Set((ids || []).map(String).filter(Boolean))].sort(); }
function entryScope(entry) { return entry?.row?.taxScopeDisposition || entry?.row?.tax_scope_disposition || entry?.row?.raw?.taxScopeDisposition || entry?.row?.raw?.tax_scope_disposition || null; }
function setFingerprint(ids) { return createHash("sha256").update(JSON.stringify(sortedUnique(ids))).digest("hex"); }
function title(value) { return String(value).split("_").map((part)=>part ? part[0].toUpperCase()+part.slice(1) : part).join(" "); }
function round(value) { return Math.round((Number(value)||0)*100)/100; }

async function loadRows(args) { const rows=[]; for(let offset=0;;offset+=PAGE_SIZE){ const page=await listDeductionTransactions({...args,pagination:{limit:PAGE_SIZE,offset},filters:{}}); rows.push(...(page.rows||[])); if(!page.pagination?.hasMore) break; } return rows; }
function fingerprint({ overview, rows, sourceRows = [], classificationRows = [], vehicleDeductions = null }) { return createHash("sha256").update(JSON.stringify({ formulaVersion: TAX_WORKSPACE_FORMULA_VERSION, engine: overview.meta?.engineVersion, bridge: overview.populationBridge?.identity_comparison, source: sourceRows.map((r)=>[r.transactionId,r.taxScopeDisposition,r.taxScopeReasonCode,r.signedAmount]), rows: rows.map((r)=>[r.transactionId,r.classificationStatus,r.taxCategory,r.deductibleAmount,r.ruleVersion,r.override?.lastChangedAt]), classifications: classificationRows.map((r)=>[r.transaction_id,r.rule_version,r.rule_code,r.updated_at,r.user_override === true,r.cpa_override === true]), vehicleDeductions })).digest("hex"); }
function validatePayload(p){
  const counts=[p.estimatedDeductibleAmount,p.evaluatedTransactionCount,p.matrixIncludedCount,p.outsideDeductionsCount,p.questionGroupCount];
  const matrixRows=Array.isArray(p.matrix)?p.matrix:[];
  const rowCount=matrixRows.reduce((sum,row)=>sum+Number(row?.transactionCount||0),0);
  const monthCount=matrixRows.reduce((sum,row)=>sum+Object.values(row?.months||{}).reduce((monthSum,month)=>monthSum+Number(month?.transactionCount||0),0),0);
  if(counts.some((v)=>!Number.isFinite(v)) || !Array.isArray(p.matrix) || p.amountContractVersion!==TAX_WORKSPACE_AMOUNT_CONTRACT_VERSION) throw coded("invalid_tax_workspace_projection");
  let matrixDeductibleAmount=0;
  for(const row of matrixRows) for(const month of Object.values(row?.months||{})) {
    const amountValues=[month?.bookExpenseAmount,month?.deductibleAmount,month?.estimatedDeductibleAmount,month?.reviewedDeductibleAmount,month?.needsInputGrossExpense];
    if(amountValues.some((value)=>!Number.isFinite(Number(value)))) throw coded("tax_workspace_amount_invalid");
    const treatmentCount=Number(month?.estimatedTransactionCount||0)+Number(month?.reviewedTransactionCount||0)+Number(month?.needsInputTransactionCount||0);
    if(treatmentCount!==Number(month?.transactionCount||0)) throw coded("tax_workspace_month_treatment_count_mismatch");
    if(!sameMoney(month?.deductibleAmount,Number(month?.estimatedDeductibleAmount||0)+Number(month?.reviewedDeductibleAmount||0))) throw coded("tax_workspace_deduction_amount_mismatch");
    matrixDeductibleAmount+=Number(month?.deductibleAmount||0);
  }
  if(!sameMoney(p.postedTransactionDeductionAmount ?? matrixDeductibleAmount,matrixDeductibleAmount)) throw coded("tax_workspace_posted_estimate_amount_mismatch");
  if (p.monthlyAllocatedMileageDeductionAmount != null) {
    const monthlyMileage = matrixRows.reduce((sum,row) => sum + Object.values(row.months || {}).reduce((sub,month) => sub + Math.round(Number(month.mileageDeductionAmount || 0) * 100),0),0) / 100;
    const unallocatedMileage = matrixRows.reduce((sum,row) => sum + Math.round(Number(row.mileageUnallocatedDeductionAmount || 0) * 100),0) / 100;
    if (!Number.isFinite(monthlyMileage) || !sameMoney(monthlyMileage,p.monthlyAllocatedMileageDeductionAmount) || !sameMoney(monthlyMileage+unallocatedMileage,p.vehicleMileageDeductionAmount)) throw coded("tax_workspace_mileage_reconciliation_failed");
  }
  const composedTotal=Number(p.postedTransactionDeductionAmount??matrixDeductibleAmount)+Number(p.vehicleMileageDeductionAmount||0)+Number(p.otherNonTransactionDeductionAmount||0);
  if(!sameMoney(p.estimatedDeductibleAmount,composedTotal)) throw coded("tax_workspace_estimate_amount_mismatch");
  const evidence=p.identityEvidence||{};
  const evaluated=requiredUniqueSet(evidence.evaluated,"tax_workspace_evaluated_identity_invalid");
  const matrix=requiredUniqueSet(evidence.matrixIncluded,"tax_workspace_matrix_identity_invalid");
  const outside=requiredUniqueSet(evidence.outsideDeductions,"tax_workspace_outside_identity_invalid");
  if(intersection(matrix,outside).size) throw coded("tax_workspace_matrix_outside_overlap");
  if(!sameSet(evaluated,new Set([...matrix,...outside]))) throw coded("tax_workspace_evaluated_not_conserved");
  const treatmentEvidence=evidence.treatments||{};
  if(!sameKeys(treatmentEvidence,["estimated","reviewed","needs_input"])) throw coded("tax_workspace_treatment_partition_invalid");
  const treatmentSets={
    estimated:requiredUniqueSet(treatmentEvidence.estimated,"tax_workspace_treatment_identity_invalid"),
    reviewed:requiredUniqueSet(treatmentEvidence.reviewed,"tax_workspace_treatment_identity_invalid"),
    needs_input:requiredUniqueSet(treatmentEvidence.needs_input,"tax_workspace_treatment_identity_invalid"),
  };
  const treatments=Object.values(treatmentSets);
  if(treatments.length!==3 || hasOverlap(treatments) || !sameSet(matrix,new Set(treatments.flatMap((set)=>[...set])))) throw coded("tax_workspace_treatment_partition_invalid");
  const categories=Object.values(evidence.categories||{}).map((ids)=>requiredUniqueSet(ids,"tax_workspace_category_identity_invalid"));
  if(hasOverlap(categories) || !sameSet(matrix,new Set(categories.flatMap((set)=>[...set])))) throw coded("tax_workspace_category_membership_invalid");
  const months=Object.values(evidence.months||{}).map((ids)=>requiredUniqueSet(ids,"tax_workspace_month_identity_invalid"));
  if(hasOverlap(months) || !sameSet(matrix,new Set(months.flatMap((set)=>[...set])))) throw coded("tax_workspace_month_membership_invalid");
  const questionSets=Object.values(evidence.questionGroups||{}).map((ids)=>requiredUniqueSet(ids,"tax_workspace_question_identity_invalid"));
  const questionUnion=new Set(questionSets.flatMap((set)=>[...set]));
  const questionSum=questionSets.reduce((sum,set)=>sum+set.size,0);
  if(hasOverlap(questionSets)) throw coded("tax_workspace_question_membership_overlap");
  if(!Array.isArray(p.questionGroups) || p.questionGroups.length!==Object.keys(evidence.questionGroups||{}).length || p.questionGroups.some((group)=>!group?.id || !group?.semanticFingerprint || !group?.semanticManifest || !Array.isArray(group?.ruleVersions))) throw coded("tax_workspace_question_semantics_invalid");
  if(new Set(p.questionGroups.map((group)=>group.id)).size!==p.questionGroups.length || p.questionGroups.some((group)=>!Object.hasOwn(evidence.questionGroups||{},group.id))) throw coded("tax_workspace_question_semantics_invalid");
  if(p.evaluatedTransactionCount!==evaluated.size || p.matrixIncludedCount!==matrix.size || p.outsideDeductionsCount!==outside.size || rowCount!==matrix.size || monthCount!==matrix.size) throw coded("tax_workspace_identity_count_mismatch");
  if(p.questionMembershipSum!==questionSum || p.questionCoveredUniqueCount!==questionUnion.size || p.questionMembershipOverlapCount!==0 || questionSum!==questionUnion.size) throw coded("tax_workspace_question_membership_mismatch");
  for(const id of questionUnion) if(!matrix.has(id)) throw coded("tax_workspace_question_outside_matrix");
  if (p.questionGroupCount !== p.questionGroups.length) throw coded("tax_workspace_question_membership_mismatch");
  if (p.resolutionWorkflows) {
    if ([...questionUnion].some(id => !treatmentSets.needs_input.has(id)) ||
      p.resolutionWorkflows.transactionCount !== [...treatmentSets.needs_input].filter(id => !questionUnion.has(id)).length) throw coded("tax_workspace_resolution_path_mismatch");
  }
  for(const [name,ids] of [["evaluated",evaluated],["matrixIncluded",matrix],["outsideDeductions",outside],["estimated",treatmentSets.estimated],["reviewed",treatmentSets.reviewed],["needsInput",treatmentSets.needs_input],["questionCovered",questionUnion]]) if(p.identityFingerprints?.[name]!==setFingerprint([...ids])) throw coded("tax_workspace_identity_fingerprint_mismatch");
}
function requiredUniqueSet(ids,code){ if(!Array.isArray(ids)||ids.some((id)=>!String(id||"").trim())||new Set(ids.map(String)).size!==ids.length) throw coded(code); return new Set(ids.map(String)); }
function sameKeys(value,expected){const keys=Object.keys(value).sort();return keys.length===expected.length&&keys.every((key,index)=>key===expected.slice().sort()[index]);}
function intersection(a,b){return new Set([...a].filter((id)=>b.has(id)));}
function sameSet(a,b){return a.size===b.size&&[...a].every((id)=>b.has(id));}
function hasOverlap(sets){const seen=new Set();for(const set of sets)for(const id of set){if(seen.has(id))return true;seen.add(id);}return false;}
function sameMoney(a,b){return Math.round(Number(a||0)*100)===Math.round(Number(b||0)*100);}

export function publicTaxWorkspaceProjection(payload) {
  if (!payload || payload.projectionVersion !== TAX_WORKSPACE_PROJECTION_VERSION) return payload;
  const safe = { ...payload };
  const matrix = safe.matrix || [];
  delete safe.identityEvidence;
  if (Array.isArray(safe.ruleCoverage)) safe.ruleCoverage = safe.ruleCoverage.map(({ transactionIds, ...item }) => ({ ...item, transactionCount: transactionIds.length }));
  if (safe.gasContext) {
    const publicSummary = value => { const { transactionIds: _ids, ...summary } = value || {}; return summary; };
    const gasTotalIds = new Set(safe.gasContext.total?.transactionIds || []);
    const assignedGasIds = new Set(Object.values(safe.gasContext.byVehicle || {}).flatMap(value => value.transactionIds || []));
    const assignmentTransactionIds = [...new Set(safe.gasContext.requiresSeparateConfirmation?.transactionIds || [])]
      .filter(id => gasTotalIds.has(id) && !assignedGasIds.has(id));
    safe.gasContext = { ...safe.gasContext, assignmentTransactionIds, total: publicSummary(safe.gasContext.total),
      coveredByStandardMileage: publicSummary(safe.gasContext.coveredByStandardMileage),
      requiresSeparateConfirmation: publicSummary(safe.gasContext.requiresSeparateConfirmation),
      otherConfirmed: publicSummary(safe.gasContext.otherConfirmed),
      periods: safe.gasContext.periods.map(publicSummary),
      byVehicle: Object.fromEntries(Object.entries(safe.gasContext.byVehicle).map(([id,value]) => [id,publicSummary(value)])) };
  }
  safe.questionGroups = (safe.questionGroups || []).map((sourceGroup) => {
    const group = { ...sourceGroup };
    delete group.semanticFingerprint;
    delete group.semanticManifest;
    delete group.ruleVersions;
    delete group.ruleVersion;
    return group;
  });
  return {
    ...safe,
    matrix: matrix.map((sourceRow) => {
      const row = { ...sourceRow };
      delete row.identityManifest;
      row.months = Object.fromEntries(Object.entries(row.months || {}).map(([month, sourceValue]) => {
        const value = { ...sourceValue };
        const identities = Array.isArray(value.identityManifest) ? value.identityManifest : [];
        const treatments = payload.identityEvidence?.treatments || {};
        const countIn = (setName) => {
          const set = new Set(treatments[setName] || []);
          return identities.reduce((count, id) => count + (set.has(id) ? 1 : 0), 0);
        };
        const estimatedTransactionCount = Number(value.estimatedTransactionCount ?? countIn("estimated"));
        const reviewedTransactionCount = Number(value.reviewedTransactionCount ?? countIn("reviewed"));
        const needsInputTransactionCount = Number(value.needsInputTransactionCount ?? countIn("needs_input"));
        const deductibleAmount = Number(value.deductibleAmount || 0);
        value.estimatedTransactionCount = estimatedTransactionCount;
        value.reviewedTransactionCount = reviewedTransactionCount;
        value.needsInputTransactionCount = needsInputTransactionCount;
        value.estimatedDeductibleAmount = Number(value.estimatedDeductibleAmount ?? (estimatedTransactionCount > 0 && reviewedTransactionCount === 0 ? deductibleAmount : 0));
        value.reviewedDeductibleAmount = Number(value.reviewedDeductibleAmount ?? (reviewedTransactionCount > 0 && estimatedTransactionCount === 0 ? deductibleAmount : 0));
        value.needsInputGrossExpense = Number(value.needsInputGrossExpense ?? value.needsReviewAmount ?? 0);
        delete value.identityManifest;
        return [month, value];
      }));
      return row;
    }),
  };
}
async function persist({supabase,payload}) { if(supabase.store){ supabase.store.tax_workspace_projections ||= []; let row=supabase.store.tax_workspace_projections.find((r)=>r.business_id===payload.canonicalBusinessId&&r.tax_year===payload.taxYear&&r.projection_version===payload.projectionVersion&&r.source_fingerprint===payload.sourceFingerprint); if(!row){row={id:randomUUID(),business_id:payload.canonicalBusinessId,tax_year:payload.taxYear,projection_version:payload.projectionVersion,formula_version:payload.formulaVersion,source_fingerprint:payload.sourceFingerprint,status:"complete",completeness:payload.completeness,projection_data:payload,generated_at:payload.generatedAt,created_at:new Date().toISOString()};supabase.store.tax_workspace_projections.push(row);} return row; } const {data,error}=await supabase.rpc("persist_tax_workspace_projection",{p_business_id:payload.canonicalBusinessId,p_tax_year:payload.taxYear,p_projection_version:payload.projectionVersion,p_formula_version:payload.formulaVersion,p_source_fingerprint:payload.sourceFingerprint,p_completeness:payload.completeness,p_payload:payload,p_generated_at:payload.generatedAt}); if(error)throw error; return data; }
function coded(code){ return Object.assign(new Error("Tax workspace projection could not be built."),{code}); }

export const __taxWorkspaceProjectionTestInternals = Object.freeze({ aggregateMonth, buildPayload, buildIdentityMatrix, fingerprint, signedExpenseAmount, validatePayload, persist, setFingerprint });
