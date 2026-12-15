import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import React, { act } from 'react';
import { create } from 'react-test-renderer';
import { build } from 'esbuild';

/* global process */
test('fresh signup discovers owner permissions, accepts completed setup and recovers failed reads', async () => {
  const directory = fs.mkdtempSync('/private/tmp/bizzi-new-business-');
  fs.symlinkSync(path.join(process.cwd(), 'node_modules'), path.join(directory, 'node_modules'), 'dir');
  const storage = new Map(), listeners = new Map();
  const previous = { window: globalThis.window, document: globalThis.document, localStorage: globalThis.localStorage, navigator: globalThis.navigator, CustomEvent: globalThis.CustomEvent };
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.localStorage = { getItem: key => storage.get(key) || null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) };
  globalThis.window = { location: { href: 'https://app.example/dashboard' }, addEventListener(name, fn) { if (!listeners.has(name)) listeners.set(name, new Set()); listeners.get(name).add(fn); },
    removeEventListener(name, fn) { listeners.get(name)?.delete(fn); }, dispatchEvent(event) { for (const fn of listeners.get(event.type) || []) fn(event); } };
  globalThis.document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} };
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { onLine: true } });
  globalThis.CustomEvent = class { constructor(type, init) { this.type = type; this.detail = init?.detail; } };
  let profile = { id: 'new-business', user_id: 'new-user', business_name: 'New business' }, fail = false;
  globalThis.__newBusinessUser = { id: 'new-user' };
  globalThis.__newBusinessDb = { from(table) {
    const filters = [];
    const q = { select() { return q; }, eq(key, value) { filters.push([key, value]); return q; }, order() { return q; }, limit() { return q; },
      async maybeSingle() {
        if (fail) return { error: new Error('Network unavailable') };
        return { data: table === 'business_profiles' && profile && filters.every(([key, value]) => profile[key] === value) ? profile : null };
      } };
    return q;
  } };
  await build({ entryPoints: ['src/context/BusinessContext.jsx'], outfile: path.join(directory, 'context.mjs'), bundle: true, platform: 'node', format: 'esm', packages: 'external',
    plugins: [{ name: 'new-business-context', setup(b) {
      b.onResolve({ filter: /supabaseClient\.js$|demoClient\.js$|AuthContext\.jsx$|AdminViewContext\.jsx$/ }, args => ({ path: args.path, namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, args => ({ contents: args.path.includes('supabaseClient') ? 'export const supabase=globalThis.__newBusinessDb;' :
        args.path.includes('demoClient') ? 'export const ensureDemoBusinessNameStored=()=>{};' : args.path.includes('AdminView') ? 'export const useAdminView=()=>({active:false,loading:false});' : 'export const useAuth=()=>({user:globalThis.__newBusinessUser,loading:false});' }));
    } }] });
  const { BusinessProvider, useBusiness } = await import(pathToFileURL(path.join(directory, 'context.mjs')));
  let state, root;
  function Probe() { state = useBusiness(); return React.createElement('div', null, state.currentBusiness?.user_id === globalThis.__newBusinessUser.id ? 'OWNER CAN CONNECT' : state.loading ? 'LOADING' : state.error ? 'RETRY' : 'NO BUSINESS'); }
  const mount = async () => { await act(async () => { root = create(React.createElement(BusinessProvider, null, React.createElement(Probe))); }); };
  try {
    await mount();
    assert.equal(root.toJSON().children[0], 'OWNER CAN CONNECT');
    assert.equal(state.businessId, 'new-business');
    assert.equal(storage.get('currentBusinessId'), 'new-business');
    await act(async () => root.unmount()); root = null; storage.clear(); profile = null;
    await mount(); assert.equal(state.loading, false); assert.equal(state.currentBusiness, null);
    profile = { id: 'created-business', user_id: 'new-user' }; storage.set('currentBusinessId', profile.id);
    await act(async () => window.dispatchEvent(new CustomEvent('bizzy:onboarding-flags-updated')));
    assert.equal(root.toJSON().children[0], 'OWNER CAN CONNECT');
    assert.equal(state.currentBusiness.id, 'created-business');
    await act(async () => root.unmount()); root = null; fail = true;
    await mount(); assert.equal(state.loading, false); assert.ok(state.error); assert.equal(root.toJSON().children[0], 'RETRY');
    fail = false;
    await act(async () => state.refreshBusinessContext());
    assert.equal(root.toJSON().children[0], 'OWNER CAN CONNECT');
    globalThis.__newBusinessUser = { id: 'different-user' }; profile = null; storage.clear();
    await act(async () => root.update(React.createElement(BusinessProvider, null, React.createElement(Probe))));
    assert.equal(state.currentBusiness, null, 'A different sign-in cannot retain the previous owner profile');
  } finally {
    if (root) await act(async () => root.unmount());
    for (const [key, value] of Object.entries(previous)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    delete globalThis.__newBusinessDb; delete globalThis.__newBusinessUser;
  }
});
