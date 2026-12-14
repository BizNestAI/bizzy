export const AUTH_TIMEOUT_MS = 15000;

export function withAuthDeadline(operation, timeoutMs = AUTH_TIMEOUT_MS) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(
      new Error('Sign-in is taking too long. Please try again in a moment.'),
      { code: 'AUTH_TIMEOUT' },
    )), timeoutMs);
  });
  return Promise.race([Promise.resolve().then(operation), timeout]).finally(() => clearTimeout(timer));
}

// Abort the underlying request as well as releasing the UI deadline.
export async function authFetch(input, init = {}, timeoutMs = AUTH_TIMEOUT_MS) {
  const controller = new AbortController();
  const parent = init.signal || (typeof Request !== 'undefined' && input instanceof Request ? input.signal : null);
  const abort = () => controller.abort(parent.reason);
  if (parent?.aborted) abort();
  else parent?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } catch (error) {
    if (controller.signal.aborted && !parent?.aborted) throw Object.assign(
      new Error('The sign-in service is not responding. Please try again in a moment.'), { code: 'AUTH_TIMEOUT' },
    );
    throw error;
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener('abort', abort);
  }
}
