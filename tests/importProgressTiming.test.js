import test from 'node:test';
import assert from 'node:assert/strict';
import { importProgressTiming as timing, recordImportProgress as record } from '../src/utils/importProgressTiming.js';
const now = Date.parse('2026-12-16T02:00:00Z');
const progress = {active:true,stage:'tax_classification',unit:'transactions',jobId:'run-a',startedAt:'2026-12-16T01:50:00Z',updatedAt:'2026-12-16T02:00:00Z',total:1000,completed:200,attempt:1};
test('ETA uses observed movement and a range, with elapsed time independent of page navigation', () => {
  let samples = record(null, {...progress,completed:100},now-60000);
  samples = record(samples,progress,now);
  assert.deepEqual(timing(progress,samples.samples,now), {elapsedMinutes:10,estimate:'5–12 minutes',delayed:false});
  assert.equal(timing(progress,[],now).estimate,null);
});
test('retries, stale progress, queues and final overview do not produce misleading ETAs', () => {
  const samples=[{at:now-60000,completed:100},{at:now,completed:200}];
  for(const patch of [{attempt:2},{updatedAt:'2026-12-16T01:50:00Z'},{queued:true},{failedCount:1},{stage:'tax_overview'},{total:200}]) assert.equal(timing({...progress,...patch},samples,now).estimate,null);
  assert.equal(timing(progress,samples,now+6*60000).delayed,true);
});
test('samples reset across jobs, attempts, total changes and counter regressions', () => {
  const history=record(null,progress,now-60000);
  for(const patch of [{jobId:'other'},{attempt:2},{total:2000},{completed:100}]) assert.equal(record(history,{...progress,...patch},now).samples.length,1);
  assert.equal(record(history,progress,now).samples.length,1);
});
