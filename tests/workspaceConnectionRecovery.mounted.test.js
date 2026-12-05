import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { create, } from 'react-test-renderer';
import { createServer } from 'vite';

test('workspace stays mounted offline and recovers without showing setup or navigating', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const listeners = new Map();
  const storage = new Map([['currentBusinessId', 'biz']]);
  globalThis.localStorage = { getItem: key => storage.get(key) || null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) };
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { onLine: true } });
  globalThis.window = { location: { href: 'https://app.example/dashboard/tax?year=2026&month=12' },
    addEventListener: (name, fn) => listeners.set(name, fn), removeEventListener: name => listeners.delete(name) };
  globalThis.document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} };
  let fail = false;
  let reads = 0;
  const query = new Proxy({}, { get: (_, key) => key === 'then' ? resolve => {
    reads++;
    return Promise.resolve(fail ? { error: new Error('network unavailable') } : { data: { id: 'biz' } }).then(resolve);
  } : () => query });
  globalThis.__workspaceApi = { from: () => query };
  const vite = await createServer({ configFile: false, ssr: { noExternal: ['react-router-dom'] }, optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, hmr: false }, appType: 'custom', plugins: [{ name: 'workspace-test-imports', enforce: 'pre',
      resolveId(id, importer) {
        if (!importer?.endsWith('/src/layout/MainLayout.jsx')) return;
        if (id === 'react' || id.includes('loadWorkspaceBusiness')) return;
        return '\0workspace:' + id;
      },
      load(id) {
        if (!id.startsWith('\0workspace:')) return;
        if (id.includes('AuthContext')) return 'export const useAuth=()=>({user:{id:"user"}});';
        if (id.includes('AdminViewContext')) return 'export const useAdminView=()=>({active:false,loading:false});';
        if (id.includes('supabaseClient')) return 'export const supabase=globalThis.__workspaceApi;';
        if (id.includes('react-router-dom')) return 'export const useLocation=()=>({pathname:"/dashboard/tax",search:"?year=2026&month=12"});export const useNavigate=()=>()=>{throw Error("unexpected navigation")};';
        if (id.includes('BusinessWizard')) return 'export default function Wizard(){return "BUSINESS SETUP";}';
        if (id.includes('useModuleTheme')) return 'export default ()=>({});';
        if (id.includes('BizzyChatContext')) return 'export const BizzyChatProvider=({children})=>children; export const useBizzyChatContext=()=>({});';
        if (id.includes('InsightsUnreadContext')) return 'export const InsightsUnreadProvider=({children})=>children;';
        return 'export default ()=>null;';
      },
    }] });
  let root;
  let mounts = 0;
  function Module() { React.useEffect(() => { mounts++; }, []); return React.createElement('input', { defaultValue: 'unsaved draft' }); }
  try {
    const { default: Layout } = await vite.ssrLoadModule('/src/layout/MainLayout.jsx');
    await act(async () => { root = create(React.createElement(Layout, null, React.createElement(Module))); });
    assert.equal(mounts, 1);
    fail = true; navigator.onLine = false;
    await act(async () => listeners.get('offline')());
    assert.match(JSON.stringify(root.toJSON()), /You’re offline/);
    assert.doesNotMatch(JSON.stringify(root.toJSON()), /BUSINESS SETUP/);
    navigator.onLine = true;
    await act(async () => listeners.get('online')());
    assert.match(JSON.stringify(root.toJSON()), /Unable to reconnect/);
    assert.equal(localStorage.getItem('currentBusinessId'), 'biz');
    fail = false;
    await act(async () => root.root.findAllByType('button').find(node => node.children.includes('Retry')).props.onClick());
    assert.doesNotMatch(JSON.stringify(root.toJSON()), /Unable to reconnect|BUSINESS SETUP/);
    assert.equal(mounts, 1);
    // Wake/focus recovers automatically too, without a browser refresh.
    const before = reads;
    await act(async () => listeners.get('focus')());
    assert.ok(reads > before);
    assert.equal(mounts, 1);
    assert.equal(window.location.href, 'https://app.example/dashboard/tax?year=2026&month=12');
  } finally {
    if (root) await act(async () => root.unmount());
    await vite.close();
    delete globalThis.__workspaceApi;
  }
});
