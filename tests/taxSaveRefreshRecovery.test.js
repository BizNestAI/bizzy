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
  b.onLoad({filter:/.*/,namespace:'transport'},a=>({loader:'js',contents:a.path.includes('taxApiClient')?names.map(n=>`export const ${n}=(...a)=>globalThis.__taxSaveApi.${n}(...a);`).join('\n'):a.path.includes('demoClient')?'export const shouldUseDemoData=()=>false;':'export const buildMockTaxFixture=()=>({});'}));
} }] });
const module = { exports: {} };
new Function('require','module','exports',compiled.outputFiles[0].text)(require,module,module.exports);
const { useTaxDeductions } = module.exports;
const workspace = (id,state='complete')=>({state,projectionId:id,sourceFingerprint:id,generatedAt:'2026-12-01T22:00:00Z',projection:{canonicalBusinessId:'business',taxYear:2026,status:'complete',questionGroups:[],matrix:[],estimatedDeductibleAmount:id==='saved'?0:100,treatmentCounts:{},generatedAt:'2026-12-01T22:00:00Z'}});

for(const mode of ['existing refresh error','late refresh failure']) test(`committed save clears ${mode} without polling, stale totals, or a false refresh banner`,async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  let latest, rejectPoll, reads=0;
  const pending=new Promise((_resolve,reject)=>{rejectPoll=reject;});
  globalThis.__taxSaveApi=new Proxy({
    getCachedTaxWorkspace:()=>null,
    getTaxWorkspace:async()=>++reads===1?workspace('old','refreshing'):pending,
    confirmGroupedTaxDeductionDecision:async()=>({appliedCount:34,classifications:[],authoritativeWorkspace:workspace('saved')}),
  },{get:(o,k)=>o[k]||(()=>Promise.resolve({rows:[]}))});
  function Harness(){latest=useTaxDeductions({businessId:'business',year:2026});return null;}
  let renderer;
  try{
    await act(async()=>{renderer=create(React.createElement(Harness));});
    await act(async()=>t.mock.timers.tick(2001));
    assert.equal(reads,2);
    if(mode==='existing refresh error'){
      await act(async()=>rejectPoll(new Error('old refresh failed')));
      assert.ok(latest.refreshError);
    }
    await act(async()=>{await latest.confirmGroupedDeductionDecision({previewId:'current',answer:'category_confirmation'});});
    assert.equal(latest.workspaceProjectionId,'saved');
    assert.equal(latest.overview.totals.estimatedDeductibleAmount,0);
    assert.equal(latest.refreshError,null);
    assert.equal(latest.rebuildPending,false);
    if(mode==='late refresh failure')await act(async()=>rejectPoll(new Error('late old refresh failed')));
    await act(async()=>t.mock.timers.tick(61000));
    assert.equal(latest.refreshError,null);
    assert.equal(latest.workspaceProjectionId,'saved');
    assert.equal(reads,2,'no extra refresh is needed after the authoritative save response');
  }finally{if(renderer)await act(async()=>renderer.unmount());delete globalThis.__taxSaveApi;t.mock.timers.reset();}
});

test('a slow rebuild keeps saved data and polls more slowly without reporting failure', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  let latest, reads = 0, state = 'refreshing';
  globalThis.__taxSaveApi = new Proxy({
    getCachedTaxWorkspace: () => null,
    getTaxWorkspace: async () => { reads += 1; return workspace(state === 'refreshing' ? 'old' : 'saved', state); },
  }, { get: (o, k) => o[k] || (() => Promise.resolve({ rows: [] })) });
  function Harness() { latest = useTaxDeductions({ businessId: 'business', year: 2026 }); return null; }
  let renderer;
  try {
    await act(async () => { renderer = create(React.createElement(Harness)); });
    now = 61_000;
    await act(async () => t.mock.timers.tick(2_000));
    assert.equal(latest.updateDelayed, true);
    assert.equal(latest.rebuildPending, true);
    assert.equal(latest.refreshError, null);
    assert.equal(latest.workspaceProjectionId, 'old');
    const slowReads = reads;
    await act(async () => t.mock.timers.tick(9_999));
    assert.equal(reads, slowReads);
    state = 'complete';
    await act(async () => t.mock.timers.tick(1));
    assert.equal(reads, slowReads + 1);
    assert.equal(latest.workspaceProjectionId, 'saved');
    assert.equal(latest.updateDelayed, false);
    assert.equal(latest.rebuildPending, false);
    assert.equal(latest.refreshError, null);
  } finally {
    await act(async () => renderer?.unmount());
    delete globalThis.__taxSaveApi;
  }
});
