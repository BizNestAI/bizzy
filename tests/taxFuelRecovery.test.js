import assert from 'node:assert/strict';
import test from 'node:test';
import {isMachineClassificationStaleForSource} from '../src/services/tax/taxPostedTransaction.repository.js';
import {classifyNormalizedTransaction} from '../src/services/tax/taxClassificationEngine.js';
import {upsertTaxClassification} from '../src/services/tax/taxClassification.repository.js';
import {buildTaxDeductionsLifecycleProjection} from '../src/services/tax/taxDeductionsLifecycleProjection.js';
import {mapDeductionTransactionRow} from '../src/components/Tax/Deductions/deductionsWorkspaceViewModel.js';
const old={transaction_id:'txn',business_id:'business',tax_year:2026,tax_category:'unclassified',classification_status:'needs_review',deductibility_status:'needs_review',deductible_percent:0,book_amount:-20,deductible_amount:0,nondeductible_amount:0,capitalizable_amount:0,source:'rule_engine',requires_review:true,metadata:{transaction_source_fingerprint:'unchanged'}};
test('saved Auto:Gas fallback is reconsidered with unchanged source and persisted as Vehicle Expense',async()=>{
 const transaction={transactionId:'txn',date:'2026-11-10',signedAmount:-20,qboAccountName:'Auto:Gas',sourceFingerprint:'unchanged'};
 assert.equal(isMachineClassificationStaleForSource(old,transaction),true);
 const result=await classifyNormalizedTransaction({businessId:'business',taxYear:2026,transaction,rules:[]});
 let saved;
 const supabase={from(){return {select(){return this;},eq(){return this;},maybeSingle:async()=>({data:old}),upsert(row){saved=row;return this;},single:async()=>({data:saved})};}};
 await upsertTaxClassification({supabase,classification:result});
 assert.equal(saved.tax_category,'vehicle_expense');
 assert.equal(saved.deductible_amount,0);
 const mapped=mapDeductionTransactionRow({...saved,taxScopeDisposition:'expense_cogs_in_matrix'});
 assert.equal(mapped.taxCategory,'vehicle_expense');
 const lifecycle=buildTaxDeductionsLifecycleProjection({rows:[mapped],businessId:'business',taxYear:2026});
 assert.equal(lifecycle.activeDecisionGroups.length,0);
 assert.equal(lifecycle.canonicalCount,1);
 assert.equal(isMachineClassificationStaleForSource({...saved,metadata:{transaction_source_fingerprint:'unchanged'}},transaction),false,'repair is not repeatedly scheduled');
});
test('fuel repair preserves manual decisions, released scope, and unrelated unresolved accounts',()=>{
 const transaction={qboAccountName:'Auto:Gas',sourceFingerprint:'unchanged'};
 for(const patch of [{classification_status:'user_confirmed'},{classification_status:'bizzi_operator_confirmed'},{classification_status:'cpa_confirmed'},{user_override:true},{cpa_override:true},{metadata:{vehicle_scope_released:true,transaction_source_fingerprint:'unchanged'}}]) assert.equal(isMachineClassificationStaleForSource({...old,...patch},transaction),false);
 assert.equal(isMachineClassificationStaleForSource(old,{...transaction,qboAccountName:'Clothing'}),false);
});
