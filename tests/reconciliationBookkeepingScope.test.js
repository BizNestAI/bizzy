/* global process */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const directory = fs.mkdtempSync('/private/tmp/bizzi-reconciliation-scope-test-');
fs.symlinkSync(path.join(process.cwd(), 'node_modules'), path.join(directory, 'node_modules'), 'dir');
const state = { startDate: '2026-12-14', profileError: null, reads: [] };
const banks = [
  ['oldest', '2025-12-16'], ['november', '2026-11-30'], ['before', '2026-12-13'],
  ['boundary', '2026-12-14'], ['pending', '2026-12-15'], ['next-month', '2027-01-01'],
].map(([id, date]) => ({ id, date, business_id: 'business', plaid_account_id: 'bank', plaid_transaction_id: `plaid-${id}`, pending: id === 'pending', is_archived: false, amount: -10 }));
banks.push({ ...banks[3], id: 'foreign', business_id: 'another-business' });
const tables = {
  bank_transactions: banks,
  transaction_categorizations: banks.map(b => ({ business_id: b.business_id, transaction_id: b.id, status: 'needs_review' })),
};
globalThis.__reconciliationScopeDb = { from(table) {
  let filters = [], first = 0, last = Infinity, order = [];
  const q = {
    select() { return q; }, eq(k, v) { filters.push(r => r[k] === v); return q; },
    gte(k, v) { filters.push(r => r[k] >= v); return q; }, lt(k, v) { filters.push(r => r[k] < v); return q; },
    not(k, _operator, v) { filters.push(r => r[k] !== v); return q; },
    in(k, v) { filters.push(r => v.includes(r[k])); return q; }, or() { return q; },
    order(k, opts = {}) { order.push([k, opts.ascending !== false]); return q; },
    range(a, b) { first = a; last = b; return q; }, limit(n) { last = n - 1; return q; },
    maybeSingle() { return q.then(result => ({ ...result, data: result.data?.[0] || null })); },
    then(resolve, reject) {
      state.reads.push(table);
      if (table === 'business_profiles' && state.profileError) return Promise.resolve({ error: state.profileError }).then(resolve, reject);
      let rows = table === 'business_profiles' ? [{ id: 'business', bookkeeping_start_date: state.startDate }] : tables[table] || [];
      rows = rows.filter(r => filters.every(f => f(r))).slice().sort((a, b) => {
        for (const [k, asc] of order) { const cmp = String(a[k]).localeCompare(String(b[k])); if (cmp) return asc ? cmp : -cmp; } return 0;
      }).slice(first, last + 1);
      return Promise.resolve({ data: rows, error: null }).then(resolve, reject);
    },
  }; return q;
} };
await build({ entryPoints: ['src/services/bookkeeping/monthlyReconciliationPipelineService.js'], outfile: path.join(directory, 'pipeline.mjs'),
  bundle: true, platform: 'node', format: 'esm', packages: 'external', plugins: [{ name: 'scope-db', setup(b) {
    b.onResolve({ filter: /supabaseAdmin\.js$/ }, () => ({ path: 'db', namespace: 'stub' }));
    b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export const supabase=globalThis.__reconciliationScopeDb;' }));
  } }] });
const service = await import(pathToFileURL(path.join(directory, 'pipeline.mjs')));

test('selected start date limits months and clips the first month inclusively', async () => {
  state.startDate = '2026-12-14';
  const months = await service.loadAvailableMonthlyReconciliationPeriods('business');
  assert.deepEqual(months.map(m => m.period_key), ['2027-01', '2026-12']);
  assert.equal(months[1].counts.total_seen, 2);
  assert.equal(months[1].counts.pending_count, 1);
  assert.equal(months[1].counts.needs_review_count, 1);
  assert.equal(months.has_more, false);
  const detail = await service.loadMonthlyReconciliationPipeline('business', { month: '2026-12' });
  assert.deepEqual(detail.rows.map(r => r.transaction_id), ['pending', 'boundary']);
  assert.equal(detail.totals.plaid_transactions_count, 2);
  assert.equal(detail.source_contract.effective_start_date, '2026-12-14');
  assert.equal(detail.totals.conservation_ok, true);
});

test('opening an old month directly cannot retrieve pre-start transactions', async () => {
  const detail = await service.loadMonthlyReconciliationPipeline('business', { month: '2026-11' });
  assert.equal(detail.total, 0);
  assert.equal(detail.totals.plaid_transactions_count, 0);
  const direct = await service.loadAuthoritativeMonthlyPlaidTransactions('business', '2026-12-01', '2027-01-01');
  assert.deepEqual(direct.map(r => r.id), ['boundary', 'pending']);
});

test('without a start date, imported historical months and older-page totals remain available', async () => {
  state.startDate = null;
  const first = await service.loadAvailableMonthlyReconciliationPeriods('business', { limit: 2 });
  assert.deepEqual(first.map(m => m.period_key), ['2027-01', '2026-12']);
  assert.equal(first[1].counts.total_seen, 3);
  assert.equal(first.has_more, true);
  const older = await service.loadAvailableMonthlyReconciliationPeriods('business', { limit: 2, before: '2026-12' });
  assert.deepEqual(older.map(m => m.period_key), ['2026-11', '2025-12']);
  assert.equal(older.has_more, false);
  const earliest = await service.loadMonthlyReconciliationPipeline('business', { month: '2025-12' });
  assert.equal(earliest.total, 1);
  assert.equal(earliest.rows[0].transaction_id, 'oldest');
});

test('scope changes take effect on the next request; profile errors cannot expose unbounded history', async () => {
  state.startDate = '2026-12-15';
  let detail = await service.loadMonthlyReconciliationPipeline('business', { month: '2026-12' });
  assert.deepEqual(detail.rows.map(r => r.transaction_id), ['pending']);
  state.startDate = '2026-12-13';
  detail = await service.loadMonthlyReconciliationPipeline('business', { month: '2026-12' });
  assert.equal(detail.total, 3);
  state.profileError = new Error('unavailable'); state.reads = [];
  try {
    await assert.rejects(service.loadAvailableMonthlyReconciliationPeriods('business'), /unavailable/);
    await assert.rejects(service.loadMonthlyReconciliationPipeline('business', { month: '2026-12' }), /unavailable/);
    assert.ok(state.reads.every(t => t === 'business_profiles'));
  } finally { state.profileError = null; }
  await assert.rejects(service.loadAvailableMonthlyReconciliationPeriods('another-business'), /reconciliation_business_scope_unavailable/);
});

test('saving a start date invalidates only that business history; failed saves preserve its cache', async () => {
  const React = await import('react');
  const { create, act } = await import('react-test-renderer');
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  let fail = false;
  globalThis.__startDateScopeFetch = async (_url, options) => {
    if (options?.method !== 'PUT') return { bookkeeping_start_date: null };
    if (fail) throw new Error('save failed');
    return { bookkeeping_start_date: JSON.parse(options.body).bookkeeping_start_date };
  };
  await build({ stdin: { contents: `export {default as StartDate} from './src/components/Plaid/BookkeepingStartDate.jsx';export {writeModuleSnapshot,readModuleSnapshot} from './src/services/modules/moduleSessionCache.js';`, resolveDir: process.cwd() },
    outfile: path.join(directory, 'start-date.mjs'), bundle: true, platform: 'node', format: 'esm', packages: 'external',
    plugins: [{ name: 'start-date-fetch', setup(b) {
      b.onResolve({ filter: /utils\/safeFetch$/ }, () => ({ path: 'fetch', namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export const apiUrl=p=>p;export const safeFetch=(...args)=>globalThis.__startDateScopeFetch(...args);' }));
    } }] });
  const { StartDate, writeModuleSnapshot, readModuleSnapshot } = await import(pathToFileURL(path.join(directory, 'start-date.mjs')));
  const scope = { businessId: 'business', view: 'reconciliation-month-history-v2' }, other = { ...scope, businessId: 'other' };
  writeModuleSnapshot('financials', scope, { months: ['old-history'] });
  writeModuleSnapshot('financials', other, { months: ['other-history'] });
  let root;
  try {
    await act(async () => { root = create(React.createElement(StartDate, { businessId: 'business' })); });
    assert.equal(root.root.findByType('button').props.disabled, false);
    await act(async () => root.root.findByType('button').props.onClick());
    await act(async () => root.root.findByType('input').props.onChange({ target: { value: '2026-12-14' } }));
    await act(async () => root.root.findByType('form').props.onSubmit({ preventDefault() {} }));
    assert.equal(readModuleSnapshot('financials', scope), null);
    assert.deepEqual(readModuleSnapshot('financials', other).data.months, ['other-history']);
    writeModuleSnapshot('financials', scope, { months: ['current-history'] }); fail = true;
    await act(async () => root.root.findByType('button').props.onClick());
    await act(async () => root.root.findByType('input').props.onChange({ target: { value: '2026-12-15' } }));
    await act(async () => root.root.findByType('form').props.onSubmit({ preventDefault() {} }));
    assert.deepEqual(readModuleSnapshot('financials', scope).data.months, ['current-history']);
  } finally {
    if (root) await act(async () => root.unmount());
    delete globalThis.__startDateScopeFetch;
  }
});
