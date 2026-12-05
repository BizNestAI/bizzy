import { CATEGORY_RESOLUTION_OPTIONS, CATEGORY_RESOLUTION_POLICIES, categoryTreatmentForAnswer } from './taxCategoryResolution.js';
import { validationError } from './taxErrors.js';

export const TRANSACTION_TAX_CATEGORY_OPTIONS = Object.freeze([
  ...CATEGORY_RESOLUTION_OPTIONS,
  { value: 'business_meals', label: 'Business Meals' },
]);

export function transactionCategoryConfirmation(category) {
  return category === 'business_meals'
    ? 'These were qualifying business meals with a business purpose, not personal meals or entertainment.'
    : CATEGORY_RESOLUTION_POLICIES[category]?.confirmation || '';
}

export function transactionCategoryChanges(input = {}) {
  if (!TRANSACTION_TAX_CATEGORY_OPTIONS.some(option => option.value === input.taxCategory)) {
    throw validationError('unsupported_tax_category', 'Choose a supported tax category. Vehicle expenses use the vehicle review workflow.');
  }
  if (input.taxCategory === 'business_meals') {
    if (input.businessPurposeConfirmed !== true) throw validationError('business_purpose_required', 'Confirm the business purpose before saving.');
    return { taxCategory: 'business_meals', deductiblePercent: 50, deductibilityStatus: 'partially_deductible', taxTreatment: 'business_meals_business_purpose_confirmed' };
  }
  return categoryTreatmentForAnswer(input, 'category_confirmation');
}
