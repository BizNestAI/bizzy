import test from 'node:test';
import assert from 'node:assert/strict';
import { taxSourceRows, withTaxSourceReadScope } from '../src/services/tax/taxSourceReadScope.js';

test('overlapping concurrent batches fetch each ID once, preserving multiple and missing rows', async () => {
  const db = {}, calls = [];
  const read = async ids => { calls.push(ids); return ids.filter(id => id !== 'missing').flatMap(id => [{ id, value: 1 }, { id, value: 2 }]); };
  await withTaxSourceReadScope(async () => {
    const [a, b] = await Promise.all([
      taxSourceRows(db, 'business-a:receipts:full', ['a', 'b', 'missing'], row => row.id, read),
      taxSourceRows(db, 'business-a:receipts:full', ['b', 'c', 'missing'], row => row.id, read),
    ]);
    assert.deepEqual(a.map(row => row.id), ['a', 'a', 'b', 'b']);
    assert.deepEqual(b.map(row => row.id), ['b', 'b', 'c', 'c']);
    assert.deepEqual(await taxSourceRows(db, 'business-a:receipts:full', ['missing'], row => row.id, read), []);
  });
  assert.deepEqual(calls, [['a', 'b', 'missing'], ['c']]);
});

test('business, projection, client and subsequent sweep have independent freshness', async () => {
  let reads = 0;
  const client = {}, other = {};
  const read = async ids => ids.map(id => ({ id, version: ++reads }));
  await withTaxSourceReadScope(async () => {
    const first = await taxSourceRows(client, 'a:full', ['id'], row => row.id, read);
    assert.deepEqual(await taxSourceRows(client, 'a:full', ['id'], row => row.id, read), first);
    await taxSourceRows(client, 'b:full', ['id'], row => row.id, read);
    await taxSourceRows(client, 'a:narrow', ['id'], row => row.id, read);
    await taxSourceRows(other, 'a:full', ['id'], row => row.id, read);
  });
  await withTaxSourceReadScope(() => taxSourceRows(client, 'a:full', ['id'], row => row.id, read));
  await taxSourceRows(client, 'a:full', ['id'], row => row.id, read);
  assert.equal(reads, 6);
});

test('failed reads are evicted and retry normally without poisoning a sweep', async () => {
  let calls = 0;
  const db = {}, read = async ids => { if (++calls === 1) throw Error('temporary'); return ids.map(id => ({ id })); };
  await withTaxSourceReadScope(async () => {
    await assert.rejects(taxSourceRows(db, 'a', ['id'], row => row.id, read), /temporary/);
    assert.deepEqual(await taxSourceRows(db, 'a', ['id'], row => row.id, read), [{ id: 'id' }]);
  });
});

test('different batch boundaries reuse 1200 source rows instead of reloading 12 overlapping pages', async () => {
  const client = {}, ids = Array.from({ length: 1200 }, (_, index) => String(index));
  let loaded = 0;
  const read = async keys => { loaded += keys.length; return keys.map(id => ({ id })); };
  await withTaxSourceReadScope(async () => {
    for (let index = 0; index < ids.length; index += 50) await taxSourceRows(client, 'business:receipt', ids.slice(index, index + 50), row => row.id, read);
    for (let index = 0; index < ids.length; index += 100) assert.equal((await taxSourceRows(client, 'business:receipt', ids.slice(index, index + 100), row => row.id, read)).length, 100);
  });
  assert.equal(loaded, 1200);
});

test('unexpected source identities reject the entire batch and can be retried', async () => {
  await withTaxSourceReadScope(async () => {
    await assert.rejects(taxSourceRows({}, 'a', ['expected'], row => row.id, async () => [{ id: 'other' }]), /identity_mismatch/);
  });
});
