import test from "node:test";
import assert from "node:assert/strict";
import { deductionTreatmentSummary, groupDeductionRules } from "../src/pages/Tax/deductionRulesPresentation.js";

test("expense summaries use plain language for structured and internal treatments", () => {
  assert.equal(deductionTreatmentSummary({ treatment: { type: "ordinary_expense" }, deductiblePercent: 100 }), "100% deductible");
  assert.equal(deductionTreatmentSummary({ treatment: "business_meals_business_purpose_confirmed", deductiblePercent: 50 }), "50% deductible");
  assert.equal(deductionTreatmentSummary({ treatment: "category_nondeductible_confirmed", deductiblePercent: 0 }), "Not deductible");
  assert.equal(deductionTreatmentSummary({ treatment: { type: "vehicle_standard_mileage_no_separate_gas" }, deductiblePercent: 0 }), "Included in mileage deduction");
  assert.equal(deductionTreatmentSummary({ treatment: "utilities_business_use_percentage", deductiblePercent: 50 }), "50% business use");
  assert.match(deductionTreatmentSummary({ needsInput: true, deductiblePercent: 100 }), /^Needs review/);
  assert.equal(deductionTreatmentSummary({ deductiblePercent: null }), "Deduction needs review");
});

test("saved and applied settings share a card while reviewed purchases stay separate and combine", () => {
  const base = { accountName: "Meals", accountId: "1", category: "business_meals", deductiblePercent: 50 };
  const [group] = groupDeductionRules({
    rules: [{ id: "saved", accountName: "Meals", taxCategory: "business_meals", deductiblePercent: 50 }],
    coverage: [
      { ...base, source: "System rule", treatment: { type: "ordinary_expense" }, transactionCount: 221 },
      { ...base, source: "Transaction decision", treatment: "business_meals_business_purpose_confirmed", transactionCount: 171 },
      { ...base, source: "Transaction decision", treatment: { type: "ordinary_expense" }, transactionCount: 16 },
      { ...base, source: "Transaction decision", deductiblePercent: 0, transactionCount: 2 },
    ],
  });
  assert.equal(group.accounts.length, 1);
  assert.equal(group.accounts[0].id, "saved");
  assert.equal(group.reviewed.length, 2);
  assert.equal(group.reviewed[0].transactionCount, 187);
  assert.equal(group.reviewed[1].summary, "Not deductible");
});
