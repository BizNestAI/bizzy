import test from 'node:test';
import assert from 'node:assert/strict';
import { getTaxWorkspaceRefreshState } from '../src/services/tax/taxWorkspaceProjection.service.js';

test('only active work keeps an existing tax workspace refreshing', async () => {
  const businessId = 'business-a';
  const taxYear = 2026;
  const row = { business_id: businessId, tax_year: taxYear };
  const state = store => getTaxWorkspaceRefreshState({ supabase: { store }, businessId, taxYear });
  assert.equal(await state({ tax_workspace_projection_requests: [{ ...row, status: 'failed' }] }), 'complete');
  for (const status of ['pending', 'processing']) {
    assert.equal(await state({ tax_workspace_projection_requests: [{ ...row, status }] }), 'refreshing');
  }
  assert.equal(await state({ tax_classification_runs: [{ ...row, status: 'running' }] }), 'refreshing');
  assert.equal(await state({ tax_classification_runs: [{ ...row, status: 'completed' }] }), 'complete');
  assert.equal(await state({ tax_classification_runs: [{ ...row, business_id: 'other', status: 'running' }, { ...row, tax_year: 2025, status: 'queued' }] }), 'complete');
});
