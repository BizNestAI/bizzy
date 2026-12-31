import test from 'node:test';
import assert from 'node:assert/strict';
import { readAccountMode, writeAccountMode, readAccountTesting, writeAccountTesting } from '../src/services/demo/accountModeStorage.js';
import { clearStoredAuthAndBusinessState, clearStoredBusinessState, markStoredSessionIdentity } from '../src/services/authSessionCleanup.js';
import { moduleSessionIdentity } from '../src/services/modules/moduleSessionCache.js';

function memoryStorage() {
  const values = new Map();
  return {
    get length() { return values.size; },
    key: index => [...values.keys()][index] ?? null,
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key),
  };
}

test('account modes default live and remain isolated across logout, signup, reload and business cleanup', () => {
  const previousWindow = globalThis.window;
  const previousStorage = globalThis.localStorage;
  const previousCustomEvent = globalThis.CustomEvent;
  const storage = memoryStorage();
  globalThis.localStorage = storage;
  globalThis.window = { localStorage: storage, sessionStorage: memoryStorage(), dispatchEvent() {} };
  globalThis.CustomEvent = class { constructor(type) { this.type = type; } };
  try {
    storage.setItem('bizzy:dataMode', 'demo');
    storage.setItem('bizzy:demo', '1');
    storage.setItem('bizzy:qbTesting', 'on');
    assert.equal(readAccountMode(), 'live');
    writeAccountMode('demo'); // Logged-out preferences must not seed the next account.
    markStoredSessionIdentity('account-a');
    assert.equal(readAccountMode(), 'live');
    assert.equal(readAccountTesting(), false);
    writeAccountMode('demo');
    writeAccountTesting(true);
    assert.equal(readAccountMode(), 'demo');
    assert.match(moduleSessionIdentity(), /account-a:customer:demo$/);
    markStoredSessionIdentity('account-a'); // Same-user reload.
    assert.equal(readAccountMode(), 'demo');
    clearStoredBusinessState();
    assert.equal(readAccountMode(), 'demo');
    clearStoredAuthAndBusinessState();
    assert.equal(readAccountMode(), 'live');
    assert.equal(storage.getItem('bizzy:dataMode'), null);
    markStoredSessionIdentity('brand-new-account-b');
    assert.equal(readAccountMode(), 'live');
    assert.equal(readAccountTesting(), false);
    assert.match(moduleSessionIdentity(), /brand-new-account-b:customer:live$/);
    writeAccountMode('live');
    clearStoredAuthAndBusinessState();
    markStoredSessionIdentity('account-a');
    assert.equal(readAccountMode(), 'demo');
    assert.equal(readAccountTesting(), true);
    writeAccountMode('live');
    assert.equal(readAccountMode(), 'live');
    writeAccountMode('demo');
    const accountATab = window.sessionStorage;
    window.sessionStorage = memoryStorage();
    markStoredSessionIdentity('brand-new-account-b');
    assert.equal(readAccountMode(), 'live');
    window.sessionStorage = accountATab;
    assert.equal(readAccountMode(), 'demo');
    assert.match(moduleSessionIdentity(), /account-a:customer:demo$/);
  } finally {
    globalThis.window = previousWindow;
    globalThis.localStorage = previousStorage;
    globalThis.CustomEvent = previousCustomEvent;
  }
});

test('unavailable storage defaults to Live Mode', () => {
  assert.equal(readAccountMode(), 'live');
  assert.equal(readAccountTesting(), false);
});
