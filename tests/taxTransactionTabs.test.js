import test from 'node:test';
import assert from 'node:assert/strict';
import {countTaxTransactionTabs, filterTaxTransactionTabs, TAX_TRANSACTION_TABS, taxTransactionStatusPresentation} from '../src/services/tax/taxTransactionTabs.js';
import { mapDeductionTransactionRow } from '../src/components/Tax/Deductions/deductionsWorkspaceViewModel.js';
const rows=[];
function add(count,classificationBucket,actionOwner,prefix){for(let i=0;i<count;i++)rows.push({id:`${prefix}-${i}`,classificationBucket,actionOwner,signedAmount:i===0?0:-10});}
add(411,'auto_classified','none','estimated');
add(367,'user_confirmed','none','reviewed');
add(82,'needs_review','customer_fact_required','answer');
add(23,'needs_review','professional_review_required','proposed-but-followup');
add(2,'unclassified','bizzi_tax_mapping_required','missing-classification');
add(29,'outside_deductions','none','outside');

test('914 evaluated rows form one disjoint partition, and each badge equals its selected rows',()=>{
 const counts=countTaxTransactionTabs(rows);
 assert.deepEqual(counts,{all:914,auto_classified:411,reviewed:367,needs_answer:82,follow_up:25,outside_deductions:29,excluded:0,updating:0});
 const members=TAX_TRANSACTION_TABS.flatMap(tab=>{const selected=filterTaxTransactionTabs(rows,tab);assert.equal(selected.length,counts[tab]);return selected.map(r=>r.id);});
 assert.equal(members.length,914);assert.equal(new Set(members).size,914);
 assert.equal(filterTaxTransactionTabs(rows,'all').length,914);
});
test('an exact processing population moves rows rather than double-counting them; zero amounts still count',()=>{
 const ids=['reviewed-0','estimated-0'];const counts=countTaxTransactionTabs(rows,ids);
 assert.equal(counts.reviewed,366);assert.equal(counts.auto_classified,410);assert.equal(counts.updating,2);
 assert.equal(filterTaxTransactionTabs(rows,'reviewed',ids).length,counts.reviewed);
 assert.equal(filterTaxTransactionTabs(rows,'updating',ids).length,2);
 assert.equal(TAX_TRANSACTION_TABS.reduce((sum,tab)=>sum+counts[tab],0),914);
});
test('explicit exclusions, outside activity and unknown follow-up stay distinct',()=>{
 const input=[{id:'excluded',classificationBucket:'excluded',actionOwner:'none'},{id:'outside',classificationBucket:'outside_deductions',actionOwner:'none'},{id:'unknown',classificationBucket:'unknown',actionOwner:'none'}];
 const counts=countTaxTransactionTabs(input);assert.equal(counts.excluded,1);assert.equal(counts.outside_deductions,1);assert.equal(counts.follow_up,1);
 assert.equal(countTaxTransactionTabs([]).all,0);
});

test('supported Supplies and Software proposals have Estimated badges without changing saved authority', () => {
 for (const category of ['supplies', 'software_subscriptions']) {
  const row = mapDeductionTransactionRow({ id: category, classification_status: 'needs_review', requires_review: true,
   tax_category: category, deductible_percent: 100, deductibility_status: 'fully_deductible', signedAmount: 0,
   source: 'rule_engine', rule_code: `${category}_gl_v3`, qboAccountId: 'account', taxScopeDisposition: 'expense_cogs_in_matrix' });
  const before = structuredClone(row);
  assert.equal(filterTaxTransactionTabs([row], 'auto_classified').length, 1);
  assert.deepEqual(taxTransactionStatusPresentation(row), { label: 'Estimated', bucket: 'auto_classified' });
  assert.deepEqual(row, before);
  assert.equal(row.status, 'needs_review');
  assert.equal(row.userOverride, false);
 }
});

test('status badges follow the same ownership and exact updating partition as each tab', () => {
 const labels = {auto_classified:'Estimated', reviewed:'Reviewed', needs_answer:'Needs input', follow_up:'Needs follow-up', outside_deductions:'Outside deductions', excluded:'Excluded', updating:'Updating'};
 const input = [...rows, {id:'excluded', classificationBucket:'excluded', actionOwner:'none'}];
 const updatingIds = ['estimated-0', 'reviewed-0'];
 for (const tab of TAX_TRANSACTION_TABS) {
  for (const row of filterTaxTransactionTabs(input, tab, updatingIds)) assert.equal(taxTransactionStatusPresentation(row, updatingIds).label, labels[tab]);
 }
});
