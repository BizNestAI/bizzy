import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import React from 'react';
import { create, act } from 'react-test-renderer';
import { build } from 'esbuild';
const require = createRequire(import.meta.url);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const hookSource = readFileSync('src/hooks/tax/useTaxDeductions.js', 'utf8');
const end = hookSource.indexOf('} from "../../services/tax/taxApiClient.js"');
const names = hookSource.slice(hookSource.lastIndexOf('import {', end) + 8, end).split(',').map(s=>s.trim()).filter(Boolean);
const compiled = await build({ entryPoints: ['src/hooks/tax/useTaxDeductions.js'], bundle: true, write: false, platform: 'node', format: 'cjs', external: ['react'], plugins: [{ name: 'hook-transport', setup(b) {
  b.onResolve({filter:/taxApiClient\.js$|demoClient\.js$|mockTaxFixture\.js$/},a=>({path:a.path,namespace:'transport'}));
  b.onLoad({filter:/.*/,namespace:'transport'},a=>({loader:'js',contents:a.path.includes('taxApiClient')?names.map(n=>`export const ${n}=(...a)=>globalThis.__taxTransactionsApi.${n}(...a);`).join('\n'):a.path.includes('demoClient')?'export const shouldUseDemoData=()=>false;':'export const buildMockTaxFixture=()=>({});'}));
} }] });
const module = { exports: {} };
new Function('require','module','exports',compiled.outputFiles[0].text)(require,module,module.exports);
const { useTaxDeductions } = module.exports;
const workspace = (id,state='complete')=>({state,projectionId:id,sourceFingerprint:id,generatedAt:'2026-12-01T22:00:00Z',projection:{canonicalBusinessId:'business',taxYear:2026,status:'complete',questionGroups:[],matrix:[],estimatedDeductibleAmount:id==='saved'?0:100,treatmentCounts:{},generatedAt:'2026-12-01T22:00:00Z'}});


const deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};};
const page=()=>({rows:[{transactionId:'expense',signedAmount:-10}],pagination:{total:1,hasMore:false},population:{projectionId:'old',evaluatedUniqueCount:1}});

for(const mode of ['ready','failure','timeout','scope change']) test(`All Transactions background prefetch: ${mode}`,async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 let latest,requests=0;const pending=deferred();const nextScope=deferred();
 globalThis.__taxTransactionsApi=new Proxy({
  getCachedTaxWorkspace:()=>null,
  getTaxWorkspace:async ({businessId})=>({...workspace('old'),projection:{...workspace('old').projection,canonicalBusinessId:businessId}}),
  getTaxWorkspaceTransactions:async({businessId})=>{requests++;return businessId==='other-business'?nextScope.promise:pending.promise;},
 },{get:(o,k)=>o[k]||(()=>Promise.resolve({rows:[]}))});
 function Harness({businessId='business'}){latest=useTaxDeductions({businessId,year:2026});return null;}
 let renderer;
 try{
  await act(async()=>{renderer=create(React.createElement(Harness));});
  assert.equal(requests,1,'prefetch starts without opening All Transactions');
  assert.equal(latest.allTransactionsLoading,true);
  if(mode==='ready'){
   await act(async()=>pending.resolve(page()));assert.equal(latest.allTransactions.rows.length,1);assert.equal(latest.allTransactionsLoading,false);
  }else if(mode==='scope change'){
   await act(async()=>renderer.update(React.createElement(Harness,{businessId:'other-business'})));
   await act(async()=>pending.resolve(page()));
   assert.equal(latest.allTransactions,null,'late rows from the previous company must not appear');
   assert.equal(requests,2);
   const next=page();next.rows=[{transactionId:'other-company-expense',signedAmount:0}];
   await act(async()=>nextScope.resolve(next));
   assert.equal(latest.allTransactions.rows[0].transactionId,'other-company-expense');
   assert.equal(latest.allTransactions.rows[0].signedAmount,0);
  }else{
   if(mode==='timeout')await act(async()=>t.mock.timers.tick(20001));
   else await act(async()=>pending.reject(new Error('service unavailable')));
   assert.equal(latest.allTransactionsLoading,false);assert.ok(latest.resourceErrors.allTransactions);
   for(let i=0;i<4;i++)await act(async()=>renderer.update(React.createElement(Harness)));
   assert.equal(requests,1,'a failure must wait for explicit retry');
   await act(async()=>{await latest.refetch({refresh:true});});
   assert.ok(latest.resourceErrors.allTransactions,'summary refresh must not erase the transaction retry state');
   globalThis.__taxTransactionsApi.getTaxWorkspaceTransactions=async()=>{requests++;return page();};
   await act(async()=>{await latest.retryQuestions();});
   assert.equal(requests,2);assert.equal(latest.allTransactions.rows.length,1);assert.equal(latest.resourceErrors.allTransactions,null);
  }
 }finally{if(renderer)await act(async()=>renderer.unmount());delete globalThis.__taxTransactionsApi;t.mock.timers.reset();}
});
