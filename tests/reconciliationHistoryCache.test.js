import test from 'node:test';
import assert from 'node:assert/strict';
import { readModuleSnapshot, writeModuleSnapshot, invalidateModuleSnapshots, clearModuleSessionCache } from '../src/services/modules/moduleSessionCache.js';

test('reconciliation history retains loaded pages and is isolated by company', () => {
  clearModuleSessionCache();
  const scope = { businessId: 'one', view: 'reconciliation-month-history' };
  const history = { months: Array.from({ length: 12 }, (_, id) => ({ id })), hasMore: true };
  writeModuleSnapshot('financials', scope, history);
  assert.deepEqual(readModuleSnapshot('financials', scope).data, history);
  assert.equal(readModuleSnapshot('financials', { ...scope, businessId: 'two' }), null);
  invalidateModuleSnapshots('financials', 'two');
  assert.ok(readModuleSnapshot('financials', scope));
  invalidateModuleSnapshots('financials', 'one');
  assert.equal(readModuleSnapshot('financials', scope), null);
});

test('session clearing removes reconciliation history', () => {
  const scope = { businessId: 'one', view: 'reconciliation-month-history' };
  writeModuleSnapshot('financials', scope, { months: [] });
  clearModuleSessionCache();
  assert.equal(readModuleSnapshot('financials', scope), null);
});
