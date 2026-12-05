import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import process from "node:process";
import { test } from "node:test";
import {
  TAX_DEDUCTION_DECISION_RULE_VERSION,
  __testables,
  buildTaxDeductionDecisionRule,
  buildGlCategoryDefault,
  updateTaxDeductionDecisionRule,
  toTaxDeductionDecisionRule,
  listTaxDeductionDecisionRules,
} from "../src/services/tax/taxDeductionDecisionRule.service.js";

test("explicit deduction decision rules are GL-scoped, company-specific, and engine-compatible", () => {
  const rule = buildTaxDeductionDecisionRule({
    businessId: "business-1",
    taxYear: 2026,
    accountName: "Meals",
    classification: {
      tax_category: "meals",
      deductibility_status: "partially_deductible",
      deductible_percent: 50,
      tax_treatment: { type: "business_meals_business_purpose_confirmed" },
    },
    input: { decisionType: "confirm_business_purpose" },
    actor: { userId: "user-1" },
  });

  assert.equal(rule.scope, "business_override");
  assert.equal(rule.version, TAX_DEDUCTION_DECISION_RULE_VERSION);
  assert.deepEqual(rule.match_conditions, { qbo_account_name_keys: ["meals"] });
  assert.equal(rule.default_deductible_percent, 50);
  assert.equal(rule.requires_review, false);
  assert.match(rule.source_reference, /^user_tax_deduction_decision:user-1:/);
});

test("rule cards only represent persisted user decisions, never an inferred classification status", () => {
  assert.equal(__testables.isExplicitTaxDeductionDecisionRule({
    scope: "business_override",
    version: TAX_DEDUCTION_DECISION_RULE_VERSION,
  }), true);
  assert.equal(__testables.isExplicitTaxDeductionDecisionRule({
    scope: "business_override",
    source_reference: "user-confirmed override by user-1",
  }), true);
  assert.equal(__testables.isExplicitTaxDeductionDecisionRule({
    scope: "business_override",
    source_reference: "system classification repair",
    classification_status: "user_confirmed",
  }), false);
});

test("decision-rule DTO preserves its forward-looking tax treatment", () => {
  const dto = toTaxDeductionDecisionRule({
    id: "rule-1",
    bookkeeping_category: "Gas",
    tax_category: "vehicle",
    deductibility_status: "nondeductible",
    default_deductible_percent: 0,
    treatment: { type: "vehicle_standard_mileage_no_separate_gas" },
  });
  assert.equal(dto.accountName, "Gas");
  assert.equal(dto.taxTreatment, "vehicle_standard_mileage_no_separate_gas");
  assert.equal(dto.deductiblePercent, 0);
});

test("Tax backend route modules import with inert local configuration", () => {
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", [
    'await import("./src/services/tax/taxDeductionsApi.service.js");',
    'await import("./src/api/tax/taxClassificationReview.routes.js");',
  ].join(" ")], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_ENV: "test",
      SUPABASE_URL: "http://127.0.0.1:54321",
      SUPABASE_SERVICE_ROLE_KEY: "test-service-role-key",
    },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});


test("saved rules list includes operator GL defaults and customer business-use rules after a fresh read", async () => {
  const calls = [];
  const rows = [
    { id: "operator", scope: "business_override", rule_code: "operator-gl-7", qbo_account_id: "7",
      bookkeeping_category: "Clothing", tax_category: "uniforms_work_clothing",
      default_deductible_percent: 100, treatment: { type: "ordinary_expense" }, source_reference: "operator decision" },
    { id: "customer", scope: "business_override", rule_code: "user-phone",
      bookkeeping_category: "Phone", tax_category: "utilities", default_deductible_percent: 50,
      treatment: { type: "business_use" }, version: TAX_DEDUCTION_DECISION_RULE_VERSION },
  ];
  const query = {
    select() { return this; },
    eq(key, value) { calls.push([key, value]); return this; },
    async order() { return { data: rows, error: null }; },
  };
  const result = await listTaxDeductionDecisionRules({
    supabase: { from(table) { assert.equal(table, "tax_deduction_rules"); return query; } },
    businessId: "business-1", taxYear: 2026,
  });
  assert.deepEqual(calls, [["business_id", "business-1"], ["tax_year", 2026], ["scope", "business_override"], ["is_active", true]]);
  assert.equal(result.length, 2);
  assert.equal(result[0].qboAccountId, "7");
  assert.equal(result[0].editable, false);
  assert.equal(result[1].deductiblePercent, 50);
  assert.equal(result[1].editable, true);
});

test("saved rules read failures propagate instead of reporting an empty rules list", async () => {
  const query = { select() { return this; }, eq() { return this; }, async order() { return { error: new Error("unavailable") }; } };
  await assert.rejects(listTaxDeductionDecisionRules({
    supabase: { from() { return query; } }, businessId: "business-1", taxYear: 2026,
  }), /unavailable/);
});


test("ordinary category defaults match the stable account ID, survive renames, and isolate companies", async () => {
  const { evaluateDeductionRules, validateDeductionRuleRow } = await import('../src/services/tax/taxDeductionRule.repository.js');
  const { classifyNormalizedTransaction } = await import('../src/services/tax/taxClassificationEngine.js');
  for (const [taxCategory, percent] of [['supplies',100],['entertainment',0]]) {
    const rule=buildGlCategoryDefault({businessId:'company',taxYear:2026,accountName:'Original',qboAccountId:'17',input:{taxCategory},actor:{userId:'admin'}});
    validateDeductionRuleRow(rule);
    const context={qbo_account_id:'17',qbo_account_name:'Renamed',date:'2026-12-05'};
    assert.ok(evaluateDeductionRules({rules:[rule],businessId:'company',transactionContext:context}).selected);
    assert.equal(evaluateDeductionRules({rules:[rule],businessId:'other',transactionContext:context}).selected,null);
    assert.equal(evaluateDeductionRules({rules:[rule],businessId:'company',transactionContext:{...context,qbo_account_id:'18',qbo_account_name:'Original'}}).selected,null);
    const result=await classifyNormalizedTransaction({businessId:'company',taxYear:2026,rules:[rule],profile:{entity_type:'sole_proprietor'},transaction:{transactionId:'new',qboAccountId:'17',qboAccountName:'Renamed',bookkeepingCategory:'Renamed',direction:'OUTFLOW',signedAmount:-50,absoluteAmount:50,date:'2026-12-05',warnings:[]}});
    assert.equal(result.taxCategory,taxCategory);
    assert.equal(result.deductiblePercent,percent);
    assert.equal(result.classificationStatus,'auto_classified');
    assert.equal(result.requiresReview,false);
    assert.equal(toTaxDeductionDecisionRule(rule).categoryDefault,true);
  }
  for (const taxCategory of ['vehicle_expense','business_meals','rent_lease','equipment_rental','utilities','unresolved']) {
    assert.equal(buildGlCategoryDefault({businessId:'company',taxYear:2026,accountName:'GL',qboAccountId:'17',input:{taxCategory}}),null);
  }
});

test("editing an ordinary category default preserves GL identity and uses the catalog rate", async () => {
 const current={id:'rule',...buildGlCategoryDefault({businessId:'company',taxYear:2026,accountName:'Supplies',qboAccountId:'17',input:{taxCategory:'supplies'}})};
 let saved;
 const query={select(){return this;},eq(){return this;},async limit(){return {data:[current]};},update(row){saved=row;return this;},async single(){return {data:{id:'rule',...saved}};}};
 const result=await updateTaxDeductionDecisionRule({supabase:{from(){return query;}},businessId:'company',taxYear:2026,ruleId:'rule',input:{taxCategory:'entertainment',deductiblePercent:100},actor:{userId:'admin'}});
 assert.equal(result.deductiblePercent,0);assert.equal(result.taxCategory,'entertainment');assert.deepEqual(saved.match_conditions,{qbo_account_ids:['17']});
 await assert.rejects(updateTaxDeductionDecisionRule({supabase:{from(){return query;}},businessId:'company',taxYear:2026,ruleId:'rule',input:{taxCategory:'vehicle_expense'}}),e=>e.code==='invalid_category_default');
});


test("legacy defaults accept category changes without carrying over the old percentage", async () => {
 const current={id:'legacy',...buildTaxDeductionDecisionRule({businessId:'company',taxYear:2026,accountName:'Parking',classification:{tax_category:'travel_transportation',deductibility_status:'fully_deductible',deductible_percent:100,tax_treatment:{type:'business_use_confirmed'}},input:{decisionType:'business_use_percent'}})};
 let saved;
 const query={select(){return this;},eq(){return this;},async limit(){return {data:[current]};},update(row){saved=row;return this;},async single(){return {data:{id:'legacy',...saved}};}};
 const args={supabase:{from(){return query;}},businessId:'company',taxYear:2026,ruleId:'legacy'};
 const result=await updateTaxDeductionDecisionRule({...args,input:{taxCategory:'entertainment',deductiblePercent:100}});
 assert.equal(result.taxCategory,'entertainment');
 assert.equal(result.deductiblePercent,0);
 assert.deepEqual(saved.match_conditions,current.match_conditions);
 await assert.rejects(updateTaxDeductionDecisionRule({...args,input:{taxCategory:'vehicle_expense'}}),e=>e.code==='invalid_category_default');
});
