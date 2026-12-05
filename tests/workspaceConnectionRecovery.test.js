import test from 'node:test';
import assert from 'node:assert/strict';
import { loadWorkspaceBusiness } from '../src/services/workspace/loadWorkspaceBusiness.js';

function client(responses) {
  const query = new Proxy({}, { get: (_, key) => key === 'then'
    ? (resolve) => Promise.resolve(responses.shift()).then(resolve)
    : () => query });
  return { from: () => query };
}

test('network errors at every lookup cannot establish incomplete setup', async () => {
  for (let step = 0; step < 4; step++) {
    const responses = [{ data: null }, { data: null }, { data: { business_id: 'biz' } }];
    responses.splice(step, 0, { error: new Error('Failed to fetch') });
    await assert.rejects(loadWorkspaceBusiness(client(responses), 'user', 'biz'), /Failed to fetch/);
  }
});
test('retry after outage restores the same requested business', async () => {
  const api = client([{ error: new Error('offline') }, { data: { id: 'biz', business_name: 'Existing business' } }]);
  await assert.rejects(loadWorkspaceBusiness(api, 'user', 'biz'));
  assert.equal((await loadWorkspaceBusiness(api, 'user', 'biz')).id, 'biz');
});
test('only successful empty owner and membership lookups establish missing setup', async () => {
  assert.equal(await loadWorkspaceBusiness(client([{ data: null }, { data: null }, { data: null }]), 'user', 'biz'), null);
});
