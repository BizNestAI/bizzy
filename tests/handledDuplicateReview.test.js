/* global process */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {hasCurrentDuplicateReview,duplicateReviewSignature} from '../src/services/bookkeeping/duplicateReviewEvidence.js';
import {createInteractivePostingCommand,processInteractivePostingCommand,getInteractivePostingCommandStatus} from '../src/services/bookkeeping/interactivePostingCommandService.js';
process.env.SUPABASE_URL ||= 'http://127.0.0.1:1';process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'synthetic';
const candidate={qbo_txn_id:'2236',qbo_txn_type:'CreditCardCharge',txn_date:'2026-11-25',amount:5.4,source_qbo_account_id:'20',destination_qbo_account_id:'meals'};
test('the displayed candidate must equal the saved decision; an unrelated saved review never hides a new candidate',()=>{
 const row={meta:{qbo_duplicate_candidates:[candidate],duplicate_override_decision:{reviewed_candidates:[candidate]}}};
 assert.equal(hasCurrentDuplicateReview(row),true);
 for(const change of [{qbo_txn_id:'2231'},{amount:5.41},{txn_date:'2026-11-24'},{source_qbo_account_id:'19'},{destination_qbo_account_id:'other'}])assert.equal(hasCurrentDuplicateReview({...row,meta:{...row.meta,qbo_duplicate_candidates:[{...candidate,...change}]}}),false);
 assert.equal(duplicateReviewSignature([{...candidate,qbo_txn_type:'Purchase'}]),duplicateReviewSignature([candidate]));
});
test('Handled review authority is scoped to source material, account and exact candidate evidence at execution',async()=>{
 const {isRejectedSoftDuplicateCandidate}=await import('../src/jobs/booksPost.cron.js');
 const item={business_id:'business',transaction_id:'nov24',date:'2026-11-24',amount:-5.4,direction:'OUTFLOW',plaid_account_id:'bank',final_qbo_account_id:'meals'};
 item.meta={duplicate_override_decision:{decision:'categorize_as_new_despite_duplicate_risk',decision_version:5,source:'monthly_review_handled',business_id:'business',transaction_id:'nov24',selected_qbo_account_id:'meals',transaction_fingerprint:{date:item.date,amount:item.amount,direction:item.direction,plaid_account_id:'bank'},reviewed_candidates:[{...candidate,consumed_by_another_transaction:true}]}};
 assert.equal(isRejectedSoftDuplicateCandidate(item,candidate,{manual:true}),true);
 assert.equal(isRejectedSoftDuplicateCandidate(item,candidate),false);
 for(const change of [{business_id:'other'},{transaction_id:'other'},{date:'2026-11-23'},{amount:-6},{direction:'INFLOW'},{plaid_account_id:'other'},{final_qbo_account_id:'other'}])assert.equal(isRejectedSoftDuplicateCandidate({...item,...change},candidate,{manual:true}),false);
 for(const change of [{qbo_txn_id:'2231'},{amount:7},{txn_date:'2026-11-24'},{deterministic:true},{source_qbo_account_id:'19'},{destination_qbo_account_id:'other'}])assert.equal(isRejectedSoftDuplicateCandidate(item,{...candidate,...change},{manual:true}),false);
});
test('Recheck authority also supports Preview & post but changed candidate material remains blocked',async()=>{
 const {isRejectedSoftDuplicateCandidate}=await import('../src/jobs/booksPost.cron.js');
 const item={business_id:'business',transaction_id:'witch',final_qbo_account_id:'entertainment',meta:{distinct_charge_schedule:{fingerprint:'saved',qbo_txn_id:'2209',date:'2026-11-09',amount:28,source_account_id:'19'},duplicate_override_decision:{decision_version:4,source:'posting_eligibility_distinct_charge',business_id:'business',transaction_id:'witch',selected_qbo_account_id:'entertainment',reviewed_candidates:[{qbo_txn_id:'2209',qbo_txn_type:'CreditCardCharge',consumed_by_another_transaction:true}]}}};
 const other={qbo_txn_id:'2209',qbo_txn_type:'Purchase',txn_date:'2026-11-09',amount:28,source_qbo_account_id:'19'};
 assert.equal(isRejectedSoftDuplicateCandidate(item,other,{manual:true}),true);
 for(const change of [{txn_date:'2026-11-10'},{amount:29},{source_qbo_account_id:'20'},{deterministic:true}])assert.equal(isRejectedSoftDuplicateCandidate(item,{...other,...change},{manual:true}),false);
});
test('preparation failure exposes the exact new-candidate blocker and replay makes no provider call',async()=>{
 const db={store:{qbo_accounts_cache:[{business_id:'business',qbo_account_id:'meals',name:'Meals',account_type:'Expense',active:true}],bookkeeping_interactive_posting_commands:[],qbo_posted_transactions:[]}};
 const cmd=await createInteractivePostingCommand({db,businessId:'business',transactionIds:['nov24'],selectedQboAccountId:'meals',idempotencyKey:'review-once'});
 let calls=0;
 const args={db,operationId:cmd.operation_id,runApprovalOperation:async()=>({blocked:[],scheduled:[{transaction_id:'nov24'}]}),postTransactionNow:async()=>{calls++;throw Object.assign(new Error('duplicate_candidate_changed_review_again'),{code:'duplicate_candidate_changed_review_again'});}};
 await processInteractivePostingCommand(args);
 const result=await getInteractivePostingCommandStatus({db,businessId:'business',operationId:cmd.operation_id});
 assert.equal(result.rows[0].internal_reason_code,'duplicate_candidate_changed_review_again');assert.match(result.user_message,/Review saved.*new or changed/);
 assert.equal(result.rows[0].ambiguous,false);assert.equal(result.rows[0].action,'review_match');assert.equal(result.posted_transaction_ids.length,0);
 await processInteractivePostingCommand(args);assert.equal(calls,1);
});

test('a changed candidate keeps the Handled acknowledgement checkbox enabled',()=>{
 const table=fs.readFileSync('src/components/Accounting/BookkeepingTransactionMirrorTable.jsx','utf8');
 assert.match(table,/checked=\{duplicateRiskAcknowledged\} disabled=\{duplicateDecisionSaved \|\| requestActive\}/);
 assert.doesNotMatch(table,/disabled=\{Boolean\(row.meta\?\.duplicate_override_decision\) \|\| requestActive\}/);
});

test('review authority covers all ordinary posting rails and still rejects unsupported workflows',async()=>{
 const {isRejectedSoftDuplicateCandidate}=await import('../src/jobs/booksPost.cron.js');
 const {isSupportedDuplicateReviewCandidate}=await import('../src/services/bookkeeping/duplicateReviewEvidence.js');
 for(const type of ['Purchase','CreditCardCharge','CreditCardCredit','Deposit','Check']) {
  const credit=['Deposit','CreditCardCredit'].includes(type);
  const current={...candidate,qbo_txn_type:type,conflict_transaction_id:'other'};
  const item={business_id:'business',transaction_id:'source',date:'2026-11-24',amount:credit?5.4:-5.4,direction:credit?'INFLOW':'OUTFLOW',plaid_account_id:'bank',final_qbo_account_id:'meals'};
  item.meta={duplicate_override_decision:{decision_version:5,source:'monthly_review_handled',business_id:item.business_id,transaction_id:item.transaction_id,selected_qbo_account_id:'meals',transaction_fingerprint:{date:item.date,amount:item.amount,direction:item.direction,plaid_account_id:'bank'},reviewed_candidates:[{...current,consumed_by_another_transaction:true}]}};
  assert.equal(isSupportedDuplicateReviewCandidate(current),true,type);
  assert.equal(isRejectedSoftDuplicateCandidate(item,current,{manual:true}),true,type);
  assert.equal(isRejectedSoftDuplicateCandidate(item,{...current,review_owner_changed:true},{manual:true}),false,type);
  assert.equal(isRejectedSoftDuplicateCandidate(item,{...current,deterministic:true},{manual:true}),false,type);
 }
 for(const type of ['Transfer','JournalEntry','Payment','SalesReceipt','Unknown'])assert.equal(isSupportedDuplicateReviewCandidate({qbo_txn_type:type}),false,type);
});
