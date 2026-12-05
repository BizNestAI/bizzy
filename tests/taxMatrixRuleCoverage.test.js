import test from "node:test";
import assert from "node:assert/strict";
import { buildMatrixRuleCoverage } from "../src/services/tax/taxMatrixRuleCoverage.js";

test("matrix coverage keeps GL contributions, reviewed decisions, and missing coverage distinct", () => {
  const row = { taxCategory: "interest_expense", qboAccountName: "CC Interest", deductiblePercent: 100, matchedRuleCode: "interest", taxTreatment: "fully_deductible" };
  const result = buildMatrixRuleCoverage([
    { id: "a", outcome: "standard_rule_applied", row },
    { id: "b", outcome: "standard_rule_applied", row: { ...row, qboAccountName: "Car Loan Interest" } },
    { id: "c", outcome: "reviewed", row: { ...row, deductiblePercent: 50 } },
    { id: "d", outcome: "customer_input_required", row: { ...row, taxCategory: "unresolved" } },
  ]);
  assert.equal(result.length, 4);
  assert.equal(result.filter(item => item.category === "interest_expense").length, 3);
  assert.equal(result[2].source, "Transaction decision");
  assert.equal(result[3].source, "Missing coverage");
  assert.equal(result[3].deductiblePercent, null);
  assert.ok(result[3].attention);
  assert.equal(result.flatMap(item => item.transactionIds).length, 4);
});

test("business-use and standard-mileage calculation evidence retain their meaning", () => {
  const [utilities, gas] = buildMatrixRuleCoverage([
    { id: "utility", outcome: "reviewed", row: { qboAccountName: "Phone", deductiblePercent: 50, raw: { taxTreatment: "utilities_business_use_percentage" } } },
    { id: "gas", outcome: "reviewed", row: { qboAccountName: "Gas", deductiblePercent: 0, raw: { taxTreatment: "vehicle_standard_mileage_no_separate_gas" } } },
  ]);
  assert.equal(utilities.businessUsePercent, 50);
  assert.match(gas.treatment, /Covered by standard mileage/);
  assert.equal(gas.businessUsePercent, null);
});
