import assert from 'node:assert/strict';
import test from 'node:test';
import {refreshUnresolvedTaxPurchaseEvidence} from '../src/services/tax/taxPurchaseEvidenceRefresh.service.js';
import {qboEnvName} from '../src/utils/qboEnv.js';
function fixture({protectedRow=false,realm='realm',rows}={}) {
 const writes=[];
 const supabase={from(table){const query={select(){return this;},eq(){return this;},or(){return this;},in(){return this;},limit(){return this;},upsert(payload){writes.push({table,payload});return Promise.resolve({error:null});},then(resolve){return Promise.resolve({data:table==='transaction_tax_classifications'?[{transaction_id:'pacific',user_override:protectedRow}]:[{transaction_id:'pacific',qbo_txn_id:'1559',qbo_txn_type:'Purchase',realm_id:realm,qbo_env:qboEnvName}]}).then(resolve);}};return query;}};
 let requests=0;
 return {writes,supabase,get requests(){return requests;},businessId:'business',taxYear:2026,authRunner:async(_,fn)=>fn('private-token',{realmId:'realm'}),fetchImpl:async()=>{requests++;return {ok:true,json:async()=>({QueryResponse:{Purchase:rows??[{Id:'1559',TxnDate:'2026-06-21',TotalAmt:112.30,MetaData:{LastUpdatedTime:'2026-12-03T20:00:00Z'},Line:[{DetailType:'AccountBasedExpenseLineDetail',Amount:112.30,AccountBasedExpenseLineDetail:{AccountRef:{value:'clothing-id',name:'Clothing'}}}]}]}})};}};
}
test('Tax refresh reads current Purchase evidence and saves Clothing before recalculation, with no QBO write or tax answer',async()=>{
 const f=fixture();const result=await refreshUnresolvedTaxPurchaseEvidence(f);
 assert.equal(result.refreshed,1);assert.equal(f.requests,1);
 assert.equal(f.writes.length,1);assert.equal(f.writes[0].table,'qbo_expense_transactions');
 assert.equal(f.writes[0].payload[0].source_snapshot.purchase.Line[0].AccountBasedExpenseLineDetail.AccountRef.name,'Clothing');
});
test('protected decisions never request or replace source snapshots through targeted recovery',async()=>{
 const f=fixture({protectedRow:true});assert.deepEqual(await refreshUnresolvedTaxPurchaseEvidence(f),{refreshed:0});assert.equal(f.requests,0);assert.equal(f.writes.length,0);
});
test('wrong realm and incomplete provider responses do not replace cached evidence',async()=>{
 for(const options of [{realm:'other'},{rows:[]},{rows:[{Id:'other'}]}]) {const f=fixture(options);await assert.rejects(refreshUnresolvedTaxPurchaseEvidence(f));assert.equal(f.writes.length,0);}
});
