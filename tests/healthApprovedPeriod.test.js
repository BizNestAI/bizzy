import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import React, { useState, useCallback } from 'react';
import { create, act } from 'react-test-renderer';
const require = createRequire(import.meta.url);
const bundled = await build({ entryPoints: ['src/hooks/useFinancialPeriod.js'], bundle: true, write: false, format: 'cjs', platform: 'node', external: ['react'], plugins: [{ name: 'period-test-boundaries', setup(b) {
  b.onResolve({ filter: /PeriodContext\.jsx$|safeFetch\.js$/ }, args => ({ path: args.path, namespace: 'fixture' }));
  b.onLoad({ filter: /.*/, namespace: 'fixture' }, args => ({ contents: args.path.includes('PeriodContext') ? 'export const usePeriod=()=>globalThis.__healthPeriod;' : 'export const safeFetch=(url)=>globalThis.__healthRequest(url);' }));
} }] });
const module = { exports: {} }; new Function('require', 'module', 'exports', bundled.outputFiles[0].text)(require, module, module.exports);
const useFinancialPeriod = module.exports.default;

test('Health opens October, permits every manual period, and adopts a newly approved month without chart resets', async () => {
  const old = { window: globalThis.window, storage: globalThis.localStorage, act: globalThis.IS_REACT_ACT_ENVIRONMENT };
  globalThis.IS_REACT_ACT_ENVIRONMENT = true; globalThis.window = new EventTarget();
  const storage = new Map([['bizzy.financialPeriod.business-a', JSON.stringify({ year: 2026, month: 9 })]]);
  globalThis.localStorage = { getItem: key => storage.get(key) || null, setItem: (key, value) => storage.set(key, value) };
  let calls = [], approved = '2026-10', fail = false, root, current, business = 'business-a';
  globalThis.__healthRequest = async url => { calls.push(url); if (fail) throw Error('offline'); return { month: approved, source: 'financial_monthly_review_stamps', approved_at: approved }; };
  function Chart() { useFinancialPeriod(business); return null; }
  function Page() {
    const [period, setPeriod] = useState({ year: 2026, month: 9 });
    const setYearMonth = useCallback((year, month) => setPeriod({ year, month }), []);
    globalThis.__healthPeriod = { period, setYearMonth };
    current = useFinancialPeriod(business, { initialize: true });
    return React.createElement(Chart);
  }
  try {
    await act(async () => { root = create(React.createElement(Page)); });
    assert.equal(current.month, 10); assert.equal(current.initializing, false); assert.equal(calls.length, 1);
    for (let month = 1; month <= 12; month++) {
      await act(async () => current.setYearMonth(2026, month)); assert.equal(current.month, month);
    }
    await act(async () => window.dispatchEvent(new Event('focus'))); assert.equal(current.month, 12);
    approved = '2026-11'; await act(async () => window.dispatchEvent(new Event('bizzy:financial-review-stamp-updated'))); assert.equal(current.month, 11);
    await act(async () => current.setYearMonth(2026, 5)); fail = true;
    await act(async () => window.dispatchEvent(new Event('focus'))); assert.equal(current.month, 5);
    fail = false; business = 'business-b'; approved = '2026-08';
    await act(async () => root.update(React.createElement(Page))); assert.equal(current.month, 8); assert.match(calls.at(-1), /business-b/);
    await act(async () => root.unmount()); root = null;
    const before = calls.length; window.dispatchEvent(new Event('focus')); assert.equal(calls.length, before);
  } finally {
    if (root) await act(async () => root.unmount());
    globalThis.window = old.window; globalThis.localStorage = old.storage; globalThis.IS_REACT_ACT_ENVIRONMENT = old.act;
    delete globalThis.__healthPeriod; delete globalThis.__healthRequest;
  }
});
