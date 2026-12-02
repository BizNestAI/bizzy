import test from 'node:test';
import assert from 'node:assert/strict';
import {countTaxTransactionTabs, filterTaxTransactionTabs, TAX_TRANSACTION_TABS} from '../src/services/tax/taxTransactionTabs.js';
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
