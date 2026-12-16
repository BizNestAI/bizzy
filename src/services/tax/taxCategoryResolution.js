import { validationError } from './taxErrors.js';

export const TEMPORARY_TAX_CATEGORIES = new Set([
  '', 'unresolved', 'unclassified', 'needs_review', 'pending',
  'pending_classification', 'unknown', 'not_determined',
]);

// One federal U.S. catalog for every business. These are current-expense
// confirmations, not unconditional deduction rates or accounting elections.
const ordinary = 'https://www.irs.gov/publications/p334';
const scheduleC = 'https://www.irs.gov/instructions/i1040sc';
const property = 'https://www.irs.gov/businesses/small-businesses-self-employed/tangible-property-final-regulations';
const clothing = 'https://www.irs.gov/irm/part4/irm_04-010-010';
export const CATEGORY_RESOLUTION_POLICIES = Object.freeze(Object.fromEntries([
  ['supplies', 'Supplies', 'These supplies were used in the business this year and are not inventory or equipment.', ordinary],
  ['office_expense', 'Office Expense', 'These are current business office expenses, not equipment or personal costs.', scheduleC],
  ['advertising', 'Advertising & Marketing', 'These are current advertising costs for the business.', ordinary],
  ['bank_fees', 'Bank Fees', 'These fees relate to business banking, not personal accounts.', ordinary],
  ['interest_expense', 'Interest Expense', 'This is deductible business interest, not loan principal; any applicable interest limits have been checked.', ordinary],
  ['taxes_licenses', 'Taxes & Licenses', 'These are deductible business taxes or licenses, not income taxes, fines or asset purchase taxes.', scheduleC],
  ['legal_professional', 'Legal & Professional', 'These are current business professional fees, not personal, startup or asset acquisition costs.', ordinary],
  ['business_insurance', 'Business Insurance', 'This covers current business operations, not personal insurance, owner health insurance or vehicle insurance.', ordinary],
  ['software_subscriptions', 'Software Subscriptions', 'These are current business subscriptions, not purchased software assets or personal costs.', ordinary],
  ['equipment_rental', 'Equipment & Tool Rental', 'This is current business equipment rental, not a vehicle rental or equipment purchase.', scheduleC],
  ['rent_lease', 'Shop, Office & Storage Rent', 'This is current business premises rent, not a home office or lease-to-own payment.', scheduleC],
  ['contract_labor', 'Subcontractors & Contract Labor', 'This is business contractor labor, not employee wages, owner draws or labor already included in inventory or asset costs.', scheduleC],
  ['job_materials', 'Job Materials & Consumables', 'These materials were used on jobs this year, are not still in stock, and are not also deducted through cost of goods sold or an asset.', ordinary],
  ['small_tools', 'Consumable Tools', 'These tools were used this year and qualify as supplies (cost $200 or less per item, or useful life of 12 months or less), not capital equipment.', property],
  ['repairs_maintenance', 'Equipment & Property Repairs', 'These are business repairs that maintain existing condition, not improvements, vehicle repairs or personal costs.', property],
  ['licenses_permits', 'Trade Licenses & Permits', 'These are current business licenses or permits, not fines or costs included in construction, inventory or assets.', scheduleC],
  ['waste_disposal_job_costs', 'Jobsite Cleanup & Disposal', 'These are business cleanup or disposal costs, not costs already included in inventory or assets.', ordinary],
  ['payment_processing_fees', 'Payment Processing Fees', 'These are fees for business customer payments and have not already been deducted elsewhere.', ordinary],
  ['equipment_fuel', 'Off-Road Equipment Fuel', 'This fuel was used in business equipment such as mowers or generators, not road vehicles or personal equipment.', ordinary],
  ['safety_supplies', 'Safety Supplies & PPE', 'These are consumable business safety supplies, not durable equipment or ordinary everyday clothing.', property],
  ['uniforms_work_clothing', 'Required Uniforms & Protective Clothing', 'This clothing is required for the work, is not suitable for everyday wear and is not worn for personal use.', clothing],
  ['education_training', 'Trade Skills & Safety Training', 'This training maintains existing trade skills; it does not meet minimum job qualifications or qualify someone for a new trade.', 'https://www.irs.gov/taxtopics/tc513'],
  ['utilities', 'Business Premises Utilities', 'These utilities are entirely for separate business premises, not a home office, household phone or mixed personal service.', scheduleC],
  ['personal_expense', 'Personal Expense', 'These are personal expenses and will receive no business deduction.', ordinary, 0],
  ['entertainment', 'Entertainment (not deductible)', 'These are entertainment expenses, not separately billed qualifying business meals, and will receive no deduction.', 'https://www.irs.gov/publications/p463', 0],
].map(([value, label, confirmation, sourceUrl, deductiblePercent = 100]) => [value, Object.freeze({
  value, label, confirmation, sourceUrl, deductiblePercent,
  jurisdiction: 'US-federal', sourceReviewedAt: '2026-12-01',
  treatment: deductiblePercent === 0 ? 'nondeductible' : 'confirmed_current_business_expense',
})])));

export const CATEGORY_RESOLUTION_OPTIONS = Object.freeze(Object.values(CATEGORY_RESOLUTION_POLICIES)
  .map(({ value, label }) => Object.freeze({ value, label })));

// Meals is a workflow choice, never an ordinary flat-rate GL default.
export const CATEGORY_REVIEW_OPTIONS = Object.freeze([
  ...CATEGORY_RESOLUTION_OPTIONS,
  Object.freeze({ value: 'business_meals', label: 'Meals — review business use' }),
]);

export function confirmedMealsTreatment() {
  return { taxCategory: 'business_meals', deductibilityStatus: 'partially_deductible',
    deductiblePercent: 50, taxTreatment: 'business_meals_business_purpose_confirmed' };
}

// Ordinary GL defaults never bypass the dedicated business-use workflows.
export const GL_CATEGORY_DEFAULT_OPTIONS = Object.freeze(CATEGORY_RESOLUTION_OPTIONS.filter(
  ({ value }) => !["rent_lease", "equipment_rental", "utilities"].includes(value)
));

// Intentionally not offered as flat-rate category confirmations. Existing
// dedicated workflows retain their business-use, method and eligibility checks.
export const CONDITIONAL_TAX_CATEGORY_POLICIES = Object.freeze({
  business_meals: Object.freeze({ defaultPercent: 50, workflow: 'business_purpose', sourceUrl: 'https://www.irs.gov/publications/p463' }),
  vehicle_expense: Object.freeze({ defaultPercent: null, workflow: 'vehicle_method', sourceUrl: 'https://www.irs.gov/publications/p463' }),
  inventory_purchases: Object.freeze({ defaultPercent: null, workflow: 'inventory_cogs_review', sourceUrl: ordinary }),
  fixed_asset_capitalizable: Object.freeze({ defaultPercent: null, workflow: 'capitalization_review', sourceUrl: property }),
  home_office: Object.freeze({ defaultPercent: null, workflow: 'home_office_review', sourceUrl: 'https://www.irs.gov/publications/p587' }),
});

// Bookkeeping suggestions are deliberately excluded: they do not establish a
// suggested tax treatment. The same facts participate in preview scope checks.
export function categoryResolutionFacts(row = {}) {
  const metadata = row.metadata || row.raw?.metadata || {};
  const suggestion = metadata.tax_category_suggestion || {};
  const confidence = Number(suggestion.confidence);
  const score = confidence <= 1 ? confidence * 100 : confidence;
  const suggestedCategory = score >= 80 && score <= 100 &&
    CATEGORY_RESOLUTION_OPTIONS.some(option => option.value === suggestion.taxCategory)
    ? suggestion.taxCategory : '';
  return {
    suggestedCategory,
    reasonCode: String(metadata.review_reason_code || metadata.reason_code || 'category_review'),
  };
}

export function categoryResolutionTitle(facts = {}, type = 'category_confirmation') {
  if (type === 'rent_treatment') return 'Confirm Rent Lease treatment';
  const label = CATEGORY_RESOLUTION_OPTIONS.find(option => option.value === facts.suggestedCategory)?.label;
  return label ? `Confirm ${label} classification` : 'Choose a tax category';
}

export function assertFinalTaxCategory(category) {
  if (TEMPORARY_TAX_CATEGORIES.has(String(category || '').trim().toLowerCase())) {
    throw validationError('temporary_tax_category', 'Choose a final tax category. Unresolved is a temporary review state.');
  }
}

export function categoryTreatmentForAnswer(input = {}, decisionType) {
  const category = String(input.taxCategory || '');
  assertFinalTaxCategory(category);
  if (category === 'business_meals' && decisionType === 'category_confirmation') {
    if (input.businessPurposeConfirmed !== true) {
      throw validationError('business_purpose_required', 'Confirm these are qualifying business meals before saving.');
    }
    return confirmedMealsTreatment();
  }
  if (!CATEGORY_RESOLUTION_OPTIONS.some(option => option.value === category)) {
    throw validationError('unsupported_tax_category', 'Choose a supported expense category or use the dedicated review workflow.');
  }
  if (input.businessPurposeConfirmed !== true) {
    throw validationError('business_purpose_required', 'Confirm the business purpose before saving.');
  }
  if (decisionType === 'rent_treatment' || ['rent_lease', 'equipment_rental'].includes(category)) {
    if (!['business_premises', 'equipment_rental'].includes(input.rentUse) || input.currentYearConfirmed !== true) {
      throw validationError('rent_clarification_required', 'Confirm what was rented and that the payment covers this tax year. Vehicle, home-office, prepaid or asset costs need separate review.');
    }
    if (category !== (input.rentUse === 'business_premises' ? 'rent_lease' : 'equipment_rental')) {
      throw validationError('rent_category_mismatch', 'The category must match what was rented.');
    }
  }
  const percent = CATEGORY_RESOLUTION_POLICIES[category].deductiblePercent;
  return {
    taxCategory: category,
    deductibilityStatus: percent ? 'fully_deductible' : 'nondeductible',
    deductiblePercent: percent,
    taxTreatment: percent ? 'category_business_purchase_confirmed' : 'category_nondeductible_confirmed',
  };
}
