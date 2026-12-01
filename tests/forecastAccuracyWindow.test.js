import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import React from 'react';
import { create, act } from 'react-test-renderer';
import { build } from 'esbuild';
import { accuracyWindow, operatingAccuracyRows } from '../src/services/accounting/operatingForecastAccuracy.js';

const require = createRequire(import.meta.url);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
async function compile(entry) {
  const result = await build({
    entryPoints: [entry], bundle: true, write: false, platform: 'node', format: 'cjs',
    jsx: 'automatic', external: ['react', 'react/jsx-runtime', 'express'],
    plugins: [{ name: 'accuracy-boundaries', setup(b) {
      b.onResolve({ filter: /safeFetch$|demoClient\.js$|^recharts$|supabaseAdmin\.js$|healthMonthlySnapshotService\.js$/ }, a => ({ path: a.path, namespace: 'boundary' }));
      b.onLoad({ filter: /.*/, namespace: 'boundary' }, a => ({ loader: 'js', contents:
        a.path.includes('supabaseAdmin') ? 'export const supabase={from:(...a)=>globalThis.__accuracyDb.from(...a)};' :
        a.path.includes('healthMonthly') ? 'export const HEALTH_ACCOUNTING_METHOD="Cash";' :
        a.path.includes('safeFetch') ? 'export const safeFetch=async()=>globalThis.__accuracyResponse;' :
        a.path.includes('demoClient') ? 'export const shouldUseDemoData=()=>false;export const getDemoData=()=>({});' :
        `import React from 'react';${['BarChart','Bar','XAxis','YAxis','Tooltip','ResponsiveContainer','Legend','CartesianGrid','LabelList'].map(n => `export const ${n}=({content,...p})=>React.createElement('${n.toLowerCase()}',p,p.children);`).join('\n')}`
      }));
    } }]
  });
  const module = { exports: {} };
  new Function('require', 'module', 'exports', result.outputFiles[0].text)(require, module, module.exports);
  return module.exports.default;
}
const Chart = await compile('src/components/Accounting/ForecastVsActualChart.jsx');
const router = await compile('src/api/accounting/forecastAccuracy.js');
const forecast = (month, generated_at = '2026-09-02T16:20:43Z') => ({
  month, baseline_revenue: 0, baseline_expenses: 0,
  effective_revenue: 999, effective_expenses: 888,
  run: { id: 'v2', generated_at }
});
const actual = month => ({ review_year: Number(month.slice(0,4)), review_month: Number(month.slice(5,7)), revenue: 0, cogs: 0, expenses: 0 });

test('completed window and generation eligibility use New York at the UTC month boundary', () => {
  const timezone = 'America/New_York';
  assert.equal(accuracyWindow(new Date('2026-12-01T02:00:00Z'), timezone).end, '2026-10-01');
  assert.equal(accuracyWindow(new Date('2026-12-01T05:00:00Z'), timezone).end, '2026-11-01');
  const rows = operatingAccuracyRows([forecast('2026-11-01', '2026-11-01T02:00:00Z')], [actual('2026-11-01')], { timezone, now: new Date('2026-12-01T05:00:00Z') });
  assert.equal(rows.length, 1); // Generated October 31 in New York.
});

test('December pre-month baseline scores only after local December ends, without review approval', () => {
  const forecasts = [forecast('2026-12-01', '2026-11-25T03:10:48Z'), forecast('2026-12-01', '2026-12-02T00:00:00Z')];
  const options = { timezone: 'America/New_York' };
  assert.deepEqual(operatingAccuracyRows(forecasts, [actual('2026-12-01')], { ...options, now: new Date('2027-01-01T02:00:00Z') }), []);
  const rows = operatingAccuracyRows(forecasts, [actual('2026-12-01')], { ...options, now: new Date('2027-01-01T05:00:00Z') });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].forecastRevenue, 0); // Immutable baseline, including zero.
  assert.deepEqual(operatingAccuracyRows(forecasts, [], { ...options, now: new Date('2027-01-01T05:00:00Z') }), []);
});

test('API bounds both sides, retains v2/Cash/current filters and returns one zero October pair', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-01T02:00:00Z') });
  const queries = [];
  globalThis.__accuracyDb = { from(table) {
    const calls = [];
    queries.push({ table, calls });
    const query = {};
    for (const method of ['select','eq','gte','lte','order','limit','maybeSingle']) query[method] = (...args) => { calls.push([method,...args]); return query; };
    query.then = resolve => resolve({ error: null, data:
      table === 'business_financial_reporting_config' ? { reporting_timezone: 'America/New_York' } :
      table === 'forecast_months' ? [forecast('2026-04-01', '2026-03-01T00:00:00Z'), forecast('2026-10-01')] :
      [actual('2026-04-01'), actual('2026-10-01')]
    });
    return query;
  } };
  try {
    let payload;
    const handler = router.stack.find(layer => layer.route).route.stack[0].handle;
    await handler({ business: { id: 'A' }, query: { months: '6' } }, { status(code) { assert.equal(code,200); return this; }, json(body) { payload = body; } });
    assert.deepEqual(payload.window.months, ['2026-05-01','2026-06-01','2026-07-01','2026-08-01','2026-09-01','2026-10-01']);
    assert.equal(payload.samples, 1);
    assert.equal(payload.rows[0].month, '2026-10-01');
    const f = queries.find(q => q.table === 'forecast_months').calls;
    for (const expected of [['gte','month','2026-05-01'],['lte','month','2026-10-01'],['eq','run.model_version','operating_accounts_monthly_v2'],['eq','run.status','completed'],['eq','run.accounting_method','Cash']]) assert.ok(f.some(c => JSON.stringify(c) === JSON.stringify(expected)));
    const a = queries.find(q => q.table === 'monthly_review_qbo_pnl_snapshots').calls;
    for (const expected of [['eq','accounting_method','Cash'],['eq','status','current'],['eq','is_current',true]]) assert.ok(a.some(c => JSON.stringify(c) === JSON.stringify(expected)));
    globalThis.__accuracyResponse = payload;
    let renderer;
    // Browser date is now December; the server window still ends in October.
    t.mock.timers.setTime(new Date('2026-12-01T12:00:00Z').getTime());
    await act(async () => { renderer = create(React.createElement(Chart, { businessId: 'A' })); });
    try {
      for (const metric of ['Revenue','Operating costs','Operating net']) {
        const button = renderer.root.findAllByType('button').find(b => b.children.includes(metric));
        await act(async () => button.props.onClick());
        const rows = renderer.root.findByType('barchart').props.data;
        assert.equal(rows.length, 1);
        assert.equal(rows[0].month, '2026-10-01');
        assert.equal(rows[0].month_label, 'Oct 2026');
        for (const key of ['forecastRevenue','forecastExpenses','forecastProfit','actualRevenue','actualExpenses','actualProfit']) assert.equal(rows[0][key], 0);
      }
    } finally { await act(async () => renderer.unmount()); }
  } finally { delete globalThis.__accuracyDb; delete globalThis.__accuracyResponse; }
});

test('expected month requires a completed Cash v2 forecast saved before its target month', async () => {
  const { firstExpectedComparisonMonth } = await import('../src/services/accounting/operatingForecastAccuracy.js');
  const valid = forecast('2026-12-01', '2026-11-25T03:10:48Z');
  Object.assign(valid.run, { status: 'completed', model_version: 'operating_accounts_monthly_v2', accounting_method: 'Cash' });
  const options = { timezone: 'America/New_York', start: '2026-06-01' };
  assert.equal(firstExpectedComparisonMonth([valid], options), '2026-12-01');
  for (const override of [{ status: 'failed' }, { model_version: 'forecast_v1' }, { accounting_method: 'Accrual' }, { generated_at: '2026-12-01T05:00:00Z' }, { generated_at: 'invalid' }]) {
    assert.equal(firstExpectedComparisonMonth([{ ...valid, run: { ...valid.run, ...override } }], options), null);
  }
  assert.equal(firstExpectedComparisonMonth([], options), null);
  assert.equal(firstExpectedComparisonMonth([{ ...valid, baseline_revenue: null }], options), null);
});

test('empty UI is neutral, expected month is optional, and errors/loading stay distinct', async () => {
  for (const response of [
    { rows: [], data_status: 'unavailable' },
    { rows: [], data_status: 'unavailable', first_expected_comparison_month: '2026-12-01' },
    { rows: [], data_status: 'generation_failed', error: 'Failed to load forecast accuracy.' }
  ]) {
    globalThis.__accuracyResponse = response;
    let renderer;
    await act(async () => { renderer = create(React.createElement(Chart, { businessId: 'A' })); });
    try {
      const markup = JSON.stringify(renderer.toJSON());
      if (response.error) {
        assert.equal(renderer.root.findAllByProps({ role: 'alert' }).length, 1);
        assert.doesNotMatch(markup, /Your first comparison is on the way|First expected comparison/);
      } else {
        assert.equal(renderer.root.findAllByProps({ role: 'alert' }).length, 0);
        assert.equal(markup.split('Your first comparison is on the way').length - 1, 1);
        assert.doesNotMatch(markup, /Forecast accuracy will appear/);
        if (response.first_expected_comparison_month) assert.match(markup, /December 2026/);
        else assert.doesNotMatch(markup, /First expected comparison/);
      }
    } finally { await act(async () => renderer.unmount()); }
  }
  let finish;
  globalThis.__accuracyResponse = new Promise(resolve => { finish = resolve; });
  let renderer;
  await act(async () => { renderer = create(React.createElement(Chart, { businessId: 'A' })); });
  assert.equal(renderer.root.findAllByProps({ 'aria-label': 'Loading forecast accuracy' }).length, 1);
  assert.doesNotMatch(JSON.stringify(renderer.toJSON()), /Your first comparison is on the way/);
  await act(async () => { finish({ rows: [], data_status: 'unavailable' }); });
  await act(async () => renderer.unmount());
  delete globalThis.__accuracyResponse;
});
