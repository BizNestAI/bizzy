// Preferences belong to an authenticated principal, never to the browser.
function storage() {
  try { return globalThis.window?.localStorage || null; } catch { return null; }
}

function keyFor(name) {
  const userId = accountModeUserId();
  return userId ? `bizzy:account:${encodeURIComponent(userId)}:${name}` : null;
}

export function accountModeUserId() {
  try {
    return globalThis.window?.sessionStorage?.getItem('bizzy:session-user') || storage()?.getItem('bizzy:session-user') || null;
  } catch { return null; }
}

export function readAccountMode() {
  try {
    const key = keyFor('dataMode');
    return key && storage()?.getItem(key) === 'demo' ? 'demo' : 'live';
  } catch { return 'live'; }
}

export function writeAccountMode(mode) {
  const key = keyFor('dataMode');
  if (key) storage()?.setItem(key, mode === 'demo' ? 'demo' : 'live');
}

export function readAccountTesting() {
  try {
    const key = keyFor('qbTesting');
    return Boolean(key && storage()?.getItem(key) === 'on');
  } catch { return false; }
}

export function writeAccountTesting(enabled) {
  const key = keyFor('qbTesting');
  if (!key) return;
  if (enabled) storage()?.setItem(key, 'on');
  else storage()?.removeItem(key);
}
