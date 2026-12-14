import test from 'node:test';
import assert from 'node:assert/strict';
import { authFetch, withAuthDeadline } from '../src/services/authRequestTimeout.js';

test('a stalled session operation releases the caller with a retryable error', async () => {
  await assert.rejects(withAuthDeadline(() => new Promise(() => {}), 10), { code: 'AUTH_TIMEOUT' });
  assert.equal(await withAuthDeadline(() => Promise.resolve('signed in'), 50), 'signed in');
});
test('authentication transport timeout aborts the request', async () => {
  const original = globalThis.fetch;
  let aborted = false;
  globalThis.fetch = (_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => { aborted = true; reject(new DOMException('Aborted', 'AbortError')); });
  });
  try {
    await assert.rejects(authFetch('https://example.invalid/auth', {}, 10), { code: 'AUTH_TIMEOUT' });
    assert.equal(aborted, true);
  } finally { globalThis.fetch = original; }
});
test('authentication errors retain their original meaning', async () => {
  const error = new Error('Invalid credentials');
  await assert.rejects(withAuthDeadline(() => Promise.reject(error)), value => value === error);
});
