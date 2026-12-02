import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CATEGORY_RESOLUTION_OPTIONS, CATEGORY_RESOLUTION_POLICIES, CONDITIONAL_TAX_CATEGORY_POLICIES, categoryTreatmentForAnswer } from '../src/services/tax/taxCategoryResolution.js';
import { getTaxCategoryMeta } from '../src/services/tax/taxCategoryCatalog.js';

test('one shared trades catalog supplies choices, IRS references and confirmed current-expense treatments', () => {
  assert.equal(CATEGORY_RESOLUTION_OPTIONS.length, 25);
  for (const { value } of CATEGORY_RESOLUTION_OPTIONS) {
    const policy = CATEGORY_RESOLUTION_POLICIES[value];
    assert.equal(new URL(policy.sourceUrl).hostname, 'www.irs.gov', value);
    assert.ok(policy.confirmation.length > 25, value);
    assert.equal(getTaxCategoryMeta(value).deductiblePercent, policy.deductiblePercent);
    assert.throws(() => categoryTreatmentForAnswer({ taxCategory: value }), e => e.code === 'business_purpose_required');
    const rentUse = value === 'rent_lease' ? 'business_premises' : 'equipment_rental';
    const result = categoryTreatmentForAnswer({ taxCategory: value, businessPurposeConfirmed: true, rentUse, currentYearConfirmed: true }, 'category_confirmation');
    assert.equal(result.deductiblePercent, ['personal_expense', 'entertainment'].includes(value) ? 0 : 100, value);
  }
});

test('conditional meals, vehicles, inventory, assets and home office cannot acquire a flat-rate deduction through category selection', () => {
  for (const key of Object.keys(CONDITIONAL_TAX_CATEGORY_POLICIES)) {
    assert.throws(() => categoryTreatmentForAnswer({ taxCategory: key, businessPurposeConfirmed: true }), e => e.code === 'unsupported_tax_category', key);
  }
  assert.equal(CONDITIONAL_TAX_CATEGORY_POLICIES.business_meals.defaultPercent, 50);
  assert.equal(CONDITIONAL_TAX_CATEGORY_POLICIES.vehicle_expense.defaultPercent, null);
  assert.match(CATEGORY_RESOLUTION_POLICIES.job_materials.confirmation, /not still in stock.*cost of goods sold/);
  assert.match(CATEGORY_RESOLUTION_POLICIES.small_tools.confirmation, /\$200.*12 months/);
  assert.match(CATEGORY_RESOLUTION_POLICIES.repairs_maintenance.confirmation, /not improvements.*vehicle repairs/);
  assert.match(CATEGORY_RESOLUTION_POLICIES.uniforms_work_clothing.confirmation, /not suitable for everyday wear/);
});

test('forward migration extends both SQL allowlists to match all UI choices without modifying saved classifications', () => {
  const sql = readFileSync('supabase/migrations/20261202090000_tax_trades_category_catalog.sql', 'utf8');
  const values = sql.match(/\$new\$(.*?)\$new\$/s)[1].split(',').map(s => s.replaceAll("'", ''));
  assert.deepEqual([...values].sort(), CATEGORY_RESOLUTION_OPTIONS.map(o => o.value).sort());
  assert.match(sql, /tax_category_resolution_facts/);
  assert.match(sql, /apply_grouped_tax_category_decision/);
  assert.doesNotMatch(sql, /update public\.transaction_tax_classifications|insert into public\.tax_deduction_rules/i);
});
