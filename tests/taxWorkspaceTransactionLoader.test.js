import { setImmediate } from 'node:timers';
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTaxWorkspaceTransactions } from '../src/services/tax/taxWorkspaceTransactionLoader.js';
const page=(start,count,total,projectionId='p1')=>({rows:Array.from({length:count},(_,i)=>({transactionId:`row-${start+i}`})),pagination:{total,hasMore:start+count<total},population:{evaluatedUniqueCount:total,projectionId}});
const deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};};

test('914 rows complete in one prefetched request',async()=>{
 const calls=[];const result=await loadTaxWorkspaceTransactions({businessId:'company',year:2026,readPage:async input=>{calls.push(input);return page(0,914,914);}});
 assert.equal(calls.length,1);assert.equal(calls[0].prefetch,true);assert.equal(result.rows.length,914);
});
test('completed pages appear before remaining pages finish, with real offsets',async()=>{
 const pending=deferred();const calls=[];const progress=[];
 const result=loadTaxWorkspaceTransactions({readPage:async input=>{calls.push(input.offset);return input.offset===0?page(0,2000,2101):pending.promise;},onProgress:p=>progress.push(p)});
 await new Promise(resolve=>setImmediate(resolve));
 assert.deepEqual(calls,[0,2000]);assert.equal(progress[0].rows.length,2000);assert.equal(progress[0].pagination.hasMore,true);
 pending.resolve(page(2000,101,2101));assert.equal((await result).rows.length,2101);assert.equal(progress.at(-1).pagination.hasMore,false);
});
test('a genuinely slow page times out once instead of restarting the population',async()=>{
 let calls=0;await assert.rejects(loadTaxWorkspaceTransactions({timeoutMs:15,readPage:()=>{calls++;return new Promise(()=>{});}}),e=>e.code==='tax_deductions_transactions_timeout');assert.equal(calls,1);
});
test('duplicate members, missing members and changing projections fail closed',async()=>{
 for(const bad of [page(0,0,2),{...page(0,2,2),rows:[{transactionId:'duplicate'},{transactionId:'duplicate'}]},page(0,1,2)]){
  bad.pagination.hasMore=false;await assert.rejects(loadTaxWorkspaceTransactions({readPage:async()=>bad}),e=>e.code==='tax_workspace_transaction_population_mismatch');
 }
 let n=0;await assert.rejects(loadTaxWorkspaceTransactions({readPage:async()=>n++?page(1,1,2,'p2'):page(0,1,2)}),e=>e.code==='tax_workspace_transaction_population_mismatch');
});
test('scope cancellation suppresses a late result; empty accounts finish normally',async()=>{
 const controller=new AbortController();const pending=deferred();let published=false;
 const result=loadTaxWorkspaceTransactions({signal:controller.signal,readPage:()=>pending.promise,onProgress:()=>{published=true;}});
 controller.abort();pending.resolve(page(0,1,1));await assert.rejects(result);assert.equal(published,false);
 const empty=await loadTaxWorkspaceTransactions({readPage:async()=>page(0,0,0)});assert.deepEqual(empty.rows,[]);
});
