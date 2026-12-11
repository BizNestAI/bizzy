import test from 'node:test';
import assert from 'node:assert/strict';
import {dedupeModuleRead,invalidateModuleSnapshots,clearModuleSessionCache} from '../src/services/modules/moduleSessionCache.js';
test('mutation cancellation retains a superseded-read reason even when the fetch layer wraps the abort',async()=>{
 clearModuleSessionCache();let ready;const started=new Promise(resolve=>{ready=resolve});
 const pending=dedupeModuleRead('financials',{businessId:'a',url:'/transactions'},signal=>new Promise((resolve,reject)=>{signal.addEventListener('abort',()=>reject(new Error('Network error calling API')),{once:true});ready();}));
 const checked=assert.rejects(pending,error=>error.code==='module_scope_invalidated');await started;invalidateModuleSnapshots('financials','a');await checked;
 assert.equal(await dedupeModuleRead('financials',{businessId:'a',url:'/transactions'},async()=>42),42);
});
test('real network errors remain errors',async()=>{
 await assert.rejects(dedupeModuleRead('financials',{businessId:'b',url:'/transactions'},async()=>{throw new Error('connection failed')}),/connection failed/);
});
