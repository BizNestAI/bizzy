import { TAX_GL_ALIAS_RULES } from "./taxGlAliasRules.js";
import { normalizeQboGlAccountKey } from "./taxQboGlNormalizer.js";
const vehicleAccountKeys = new Set(TAX_GL_ALIAS_RULES.filter((rule) => rule.tax_category === "vehicle_expense").flatMap((rule) => rule.aliasKeys));

const fuelAccountKeys = new Set(TAX_GL_ALIAS_RULES.filter(rule => rule.code === "vehicle_fuel_review_gl_v3" || rule.rule_code === "vehicle_fuel_review_gl_v3").flatMap(rule => rule.aliasKeys));
export function isVehicleFuelAccount(name) {
  const key = normalizeQboGlAccountKey(name);
  return fuelAccountKeys.has(key) || /^(auto|automobile|vehicle|motor vehicle|truck|fleet) (gas|fuel|gasoline|petrol|diesel)$/.test(key);
}

// Protection against bulk automation and finality are independent properties.
export const VEHICLE_WORKFLOW_AUTHORITY = Symbol("server-validated-vehicle-workflow");
export function vehicleRowMetadata(row = {}) { return row.metadata || row.raw?.metadata || row.raw?.classification?.metadata || { vehicle_id: row.vehicleId || row.raw?.vehicleId, decision_authority: row.decisionAuthority || row.raw?.decisionAuthority }; }
export function vehicleTaxTreatmentType(row = {}) {
  const types = [row.tax_treatment, row.raw?.tax_treatment, row.raw?.taxTreatment, row.raw?.raw?.tax_treatment, row.raw?.raw?.taxTreatment, row.taxTreatment]
    .map((value) => typeof value === "string" ? value : value?.type || "");
  return types.find((type) => type.startsWith("vehicle_")) || types.find(Boolean) || "";
}
export function isVehicleExpenseRow(row = {}) {
  const metadata = vehicleRowMetadata(row);
  const category = String(row.tax_category || row.taxCategory || row.raw?.tax_category || "").toLowerCase();
  if (metadata.vehicle_scope_released === true && !/vehicle|^auto$/.test(category)) return false;
  const treatment = vehicleTaxTreatmentType(row);
  return /vehicle|^auto$/.test(category) || String(treatment).startsWith("vehicle_") || isVehicleFuelAccount(row.source_qbo_account_name || row.qboAccountName || row.bookkeeping_category || row.bookkeepingCategory || row.raw?.source_qbo_account_name) || vehicleAccountKeys.has(normalizeQboGlAccountKey(row.source_qbo_account_name || row.qboAccountName || row.bookkeeping_category || row.bookkeepingCategory || row.raw?.source_qbo_account_name || ""));
}
export function taxDecisionAuthority(row = {}) {
  const status = row.classification_status || row.classificationStatus || row.status;
  const metadata = vehicleRowMetadata(row);
  if (row.cpa_override || row.cpaOverride || ["cpa_confirmed", "accountant_reviewed"].includes(status)) return { type: "cpa", rank: 5, protected: true };
  if (status === "bizzi_operator_confirmed") return { type: "manual", rank: 4, protected: true };
  if (metadata.decision_authority === "vehicle_method" && !metadata.manual_vehicle_correction) return { type: "vehicle_method", rank: 2, protected: true };
  if (row.user_override || row.userOverride || status === "user_confirmed") return { type: "user", rank: 3, protected: true };
  return { type: (row.rule_code || row.ruleCode || row.source === "rule_engine") ? "suggestion" : "unresolved", rank: 1, protected: false };
}
export function vehicleTreatmentProvenanceLabel(row = {}) {
  const status = row.classification_status || row.classificationStatus || row.status;
  const requiresReview = ["needs_review", "needs_tax_review"].includes(status) || ((row.requires_review === true || row.requiresReview === true) && !["user_confirmed", "cpa_confirmed", "bizzi_operator_confirmed"].includes(status));
  if (requiresReview) return (row.source || row.classificationSource || row.raw?.source) === "rule_engine" ? "Suggested — needs confirmation" : "Needs Input";
  if (vehicleMethodNeedsConfirmation(row)) return "Needs Input";
  const authority = taxDecisionAuthority(row);
  if (vehicleRowMetadata(row).business_gas_default === true) return "Estimated — business gas setting";
  if (authority.type === "cpa") return "Reviewed — CPA decision";
  const treatment = String(vehicleTaxTreatmentType(row));
  if (treatment.includes("standard_mileage")) return "Reviewed — covered by standard mileage";
  if (treatment.includes("no_business_use")) return "Reviewed — manually excluded";
  if (treatment.includes("actual_expense")) return `Reviewed — actual expenses at ${Number(row.deductible_percent ?? row.deductiblePercent ?? 0)}%`;
  if (treatment.includes("manual_excluded") || status === "excluded") return "Reviewed — manually excluded";
  return authority.protected ? "Reviewed — manual decision" : "Suggested — needs confirmation";
}

// Evidence is attached only by server reads of the persisted election/vehicle tables.
// A historical treatment string or protected/manual flag is never an election.
export function hasConfirmedVehicleElection(row = {}, method = null) {
  const evidence = row.vehicleElectionEvidence || row.raw?.vehicleElectionEvidence;
  const metadata = vehicleRowMetadata(row);
  const businessId = row.businessId || row.business_id || row.raw?.business_id;
  const taxYear = row.taxYear || row.tax_year || row.raw?.tax_year;
  const vehicleId = row.vehicleId || metadata.vehicle_id;
  const date = row.date || row.transaction_date || row.transactionDate;
  return Boolean(evidence?.id && evidence.electedBy && evidence.electedAt &&
    ["active", "finalized"].includes(evidence.status) && !evidence.supersededBy &&
    businessId && String(evidence.businessId) === String(businessId) &&
    Number(evidence.taxYear) === Number(taxYear) && vehicleId && String(evidence.vehicleId) === String(vehicleId) &&
    (!method || evidence.method === method) && date && evidence.effectiveStart <= date && evidence.effectiveEnd >= date);
}
export function vehicleMethodNeedsConfirmation(row = {}) {
  if (!isVehicleExpenseRow(row)) return false;
  const treatment = vehicleTaxTreatmentType(row);
  if (/manual_excluded|no_business_use/.test(treatment)) return false;
  const method = treatment.includes("standard_mileage") ? "standard_mileage" : treatment.includes("actual_expense") ? "actual_expenses" : null;
  return !hasConfirmedVehicleElection(row, method);
}
export function attachVehicleElectionEvidence(rows, { businessId, taxYear, workflows } = {}) {
  return rows.map(row => {
    row = applyBusinessGasDefault(row, { businessId, taxYear, workflows });
    const vehicleId = row.vehicleId || vehicleRowMetadata(row).vehicle_id;
    const vehicle = (workflows?.vehicles || []).find(v => String(v.id) === String(vehicleId));
    const election = vehicle?.status === "active" ? vehicle.election : null;
    return { ...row, businessId, taxYear, vehicleElectionEvidence: election ? {
      ...election, businessId, taxYear, vehicleId: vehicle.id,
    } : null };
  });
}

// A single saved annual setting is the business gas default. Physical vehicle
// profiles are optional; conflicting historical settings are never guessed.
export function applyBusinessGasDefault(row, { businessId, taxYear, workflows } = {}) {
  if ((workflows?.vehicles || []).filter(v => v.status === 'active').length !== 1) return row;
  const active = (workflows?.vehicles || []).filter(v => v.status === 'active' &&
    ['active','finalized'].includes(v.election?.status) && !v.election.supersededBy);
  if (active.length !== 1) return row;
  const vehicle = active[0], election = vehicle.election;
  const metadata = vehicleRowMetadata(row);
  const scope = row.taxScopeDisposition || row.tax_scope_disposition;
  const date = row.date || row.transaction_date;
  if (scope && scope !== 'expense_cogs_in_matrix') return row;
  if (!date || date < election.effectiveStart || date > election.effectiveEnd || !election.electedBy || !election.electedAt) return row;
  const authority = taxDecisionAuthority(row);
  const treatmentType = vehicleTaxTreatmentType(row);
  const category = row.taxCategory || row.tax_category;
  // Legacy business-purpose confirmations did not save an election reference.
  // Resolve the missing method without replacing a deliberate manual treatment.
  const legacyMethodConfirmation = authority.type === 'user' && category === 'vehicle_expense' &&
    !metadata.manual_vehicle_correction && (treatmentType === 'vehicle_expense' ||
      treatmentType === 'vehicle_standard_mileage_no_separate_gas' && election.method === 'standard_mileage');
  if (row.vehicleId || metadata.vehicle_id || metadata.vehicle_scope_released || (authority.protected && !legacyMethodConfirmation) ||
      ['excluded','needs_tax_review','failed'].includes(row.status || row.classificationStatus || row.classification_status) ||
      !isVehicleFuelAccount(row.qboAccountName || row.source_qbo_account_name)) return row;
  const percent = election.method === 'standard_mileage' ? 0 : Number(election.businessUsePercent);
  if (!Number.isFinite(percent) || percent < 0 || percent > 100 || !['standard_mileage','actual_expenses'].includes(election.method)) return row;
  const signed = Number(row.signedAmount ?? row.book_amount);
  if (!Number.isFinite(signed)) return row;
  const amount = Math.round((Math.round(Math.abs(signed)*100)*percent/100) + 1e-8)/100;
  const treatment = election.method === 'standard_mileage' ? 'vehicle_standard_mileage_no_separate_gas' : 'vehicle_actual_expense_business_use';
  const confirmedLegacyMileage = legacyMethodConfirmation && treatmentType === 'vehicle_standard_mileage_no_separate_gas';
  const effectiveStatus = confirmedLegacyMileage ? 'user_confirmed' : 'auto_classified';
  return { ...row, businessId, taxYear, vehicleId:vehicle.id,
    taxCategory:'vehicle_expense', tax_category:'vehicle_expense',
    deductibleAmount:amount, deductible_amount:amount, deductiblePercent:percent, deductible_percent:percent,
    nondeductibleAmount:Math.abs(signed)-amount, nondeductible_amount:Math.abs(signed)-amount,
    taxTreatment:treatment, tax_treatment:treatment,
    status:effectiveStatus,
    classificationStatus:effectiveStatus,
    classification_status:effectiveStatus,
    userOverride:legacyMethodConfirmation && treatmentType === 'vehicle_expense' ? false : row.userOverride,
    user_override:legacyMethodConfirmation && treatmentType === 'vehicle_expense' ? false : row.user_override,
    requiresReview:false, requires_review:false, source:'system',
    metadata:{...metadata, vehicle_id:vehicle.id, vehicle_election_id:election.id, vehicle_method:election.method, business_gas_default:!confirmedLegacyMileage},
    reason:'Applied the saved business gas setting.', explanation:'Applied the saved business gas setting.',
  };
}
