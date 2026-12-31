import demoData from './demoData.json';

import { readAccountMode, writeAccountMode, readAccountTesting, writeAccountTesting } from './accountModeStorage.js';

function clone(payload) {
  if (typeof structuredClone === 'function') {
    try { return structuredClone(payload); } catch (_) { /* fall through */ }
  }
  return JSON.parse(JSON.stringify(payload));
}

function getLocalStorage() {
  if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function getStoredBusinessName() {
  const storage = getLocalStorage();
  if (!storage) return '';
  const keys = ['bizzy:businessName', 'currentBusinessName', 'business_name'];
  for (const key of keys) {
    const val = storage.getItem(key);
    if (val) return val;
  }
  return '';
}

const getModeOverride = readAccountMode;
const setModeOverride = writeAccountMode;
const getTestingFlag = readAccountTesting;
function setTestingFlag(enabled) {
  writeAccountTesting(enabled);
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('bizzy:testing-mode-changed', { detail: enabled }));
}

function bestBusinessName(candidate) {
  if (!candidate) return getStoredBusinessName();
  if (typeof candidate === 'string') return candidate;
  return (
    candidate?.business_name ||
    candidate?.businessName ||
    candidate?.name ||
    getStoredBusinessName()
  );
}

export function getDemoData() {
  return clone(demoData);
}

export function getDemoBusinessName() {
  return demoData?.meta?.businessName || "";
}

export function shouldUseDemoData() {
  if (isTestingMode()) return false;
  return getModeOverride() === 'demo';
}

export function ensureDemoBusinessNameStored(business) {
  const storage = getLocalStorage();
  if (!storage) return;
  const name = bestBusinessName(business);
  if (!name) return;
  try {
    storage.setItem('bizzy:businessName', name);
  } catch {
    // no-op
  }
}

export function getDemoMode() {
  return getModeOverride();
}

export function setDemoMode(mode) {
  try {
    setModeOverride(mode);

  } catch {
    // ignore
  } finally {
    if (typeof window !== 'undefined') {
      try {
        window.dispatchEvent(new CustomEvent('bizzy:demo-mode-changed', { detail: mode }));
      } catch {
        /* ignore */
      }
    }
  }
}

export function isLiveModeForced() {
  return getModeOverride() === 'live';
}

export function isTestingMode() {
  return getTestingFlag();
}

// True when we should show only live/sandbox data (no mock/demo fallbacks)
export function shouldForceLiveData() {
  return isTestingMode() || isLiveModeForced();
}

export function setTestingMode(enabled) {
  try {
    setTestingFlag(!!enabled);
  } catch {
    // ignore storage failures
  }
}
