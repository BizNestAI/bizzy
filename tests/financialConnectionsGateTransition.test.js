/* global global, process */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import React from 'react';
import { create, act } from 'react-test-renderer';
import { build } from 'esbuild';

test('entering financial routes blocks destination mounts while checks are pending and disconnected', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'financial-gate-'));
  fs.symlinkSync(path.join(process.cwd(), 'node_modules'), path.join(directory, 'node_modules'), 'dir');
  global.IS_REACT_ACT_ENVIRONMENT = true;
  const previousWindow = global.window;
  global.window = { addEventListener() {}, removeEventListener() {} };
  global.__financialGateBusiness = { businessId: 'biz', currentBusiness: { id: 'biz' }, loading: false };
  const pending = [];
  global.__financialGateFetch = () => new Promise(resolve => pending.push(resolve));
  const bundle = await build({ entryPoints: ['src/components/common/FinancialConnectionsGate.jsx'], bundle: true,
    external: ['react'], format: 'esm', platform: 'node', packages: 'external', write: false,
    plugins: [{ name: 'gate-stubs', setup(b) {
      b.onResolve({ filter: /BusinessContext$|AdminViewContext.jsx$|useDemoMode.js$|demoClient.js$|safeFetch$|LiveModePlaceholder.jsx$/ }, args => ({ path: args.path, namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, args => ({ contents:
        args.path.includes('BusinessContext') ? "export const useBusiness=()=>globalThis.__financialGateBusiness;" :
        args.path.includes('AdminView') ? 'export const useAdminView=()=>({active:false});' :
        args.path.includes('useDemoMode') ? 'export default ()=>"live";' :
        args.path.includes('demoClient') ? 'export const shouldUseDemoData=()=>false;' :
        args.path.includes('safeFetch') ? 'export const apiUrl=p=>p;export const safeFetch=()=>globalThis.__financialGateFetch();' :
        'import React from "react";export default ()=>React.createElement("button",null,"Connect accounts");' }));
    } }],
  });
  const file = path.join(directory, 'gate.mjs'); fs.writeFileSync(file, bundle.outputFiles[0].text);
  const Gate = (await import(pathToFileURL(file))).default;
  let bookMounts = 0;
  function Books() { bookMounts++; return React.createElement('div', null, 'Books content'); }
  let root;
  try {
    await act(async () => { root = create(React.createElement(Gate, { enabled: false }, 'Chat')); });
    await act(async () => { root.update(React.createElement(Gate, { enabled: true }, React.createElement(Books))); });
    assert.equal(bookMounts, 0);
    assert.equal(root.toJSON().props.role, 'status');
    assert.doesNotMatch(JSON.stringify(root.toJSON()), /Connect accounts/);
    await act(async () => { pending.splice(0).forEach(resolve => resolve({ connected: false, accounts_count: 0 })); });
    assert.equal(bookMounts, 0);
    assert.equal(root.toJSON().children[0], 'Connect accounts');
    await act(async () => { root.unmount(); root = create(React.createElement(Gate, { enabled: true }, React.createElement(Books))); });
    assert.doesNotMatch(JSON.stringify(root.toJSON()), /Connect accounts/);
    await act(async () => { pending.splice(0).forEach(resolve => resolve({ connected: true, accounts_count: 1 })); });
    assert.equal(root.toJSON().children[0], 'Books content');
    global.__financialGateBusiness = { businessId: null, currentBusiness: null, loading: false };
    await act(async () => root.update(React.createElement(Gate, { enabled: true }, React.createElement(Books))));
    assert.equal(root.toJSON().children[0], 'Connect accounts', 'Missing business scope cannot leave the connection screen spinning forever');
    global.__financialGateBusiness = { businessId: 'new-business', currentBusiness: null, loading: false, error: new Error('network') };
    await act(async () => root.update(React.createElement(Gate, { enabled: true }, React.createElement(Books))));
    assert.notEqual(root.toJSON().props.role, 'status', 'A failed profile read renders recovery instead of a perpetual loader');
    const layout = fs.readFileSync('src/layout/DashboardLayout.jsx', 'utf8');
    assert.ok(layout.indexOf('<FinancialConnectionsGate') < layout.indexOf('<AnimatePresence mode="wait">'));
    assert.ok(layout.indexOf('</FinancialConnectionsGate>') > layout.indexOf('</AnimatePresence>'));
  } finally {
    if (root) await act(async () => root.unmount());
    delete global.__financialGateFetch;
    delete global.__financialGateBusiness;
    global.window = previousWindow;
  }
});
