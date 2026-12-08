// Durable cleanup: failures leave the account fenced and retry on the worker.
// Provider credentials are cleared only after a successful remote disconnect.
export async function processAccountClosure(userId, { db, providers, now = () => new Date() }) {
  const check = (result) => { if (result.error) throw result.error; return result.data; };
  const at = now().toISOString();
  const lease = new Date(now().getTime() + 10 * 60_000).toISOString();
  const claimed = check(await db.from('account_closures').update({ lease_until: lease, last_attempt_at: at })
    .eq('user_id', userId).eq('state', 'closing').or(`lease_until.is.null,lease_until.lt.${at}`).select('user_id'));
  if (!claimed?.length) return false;
  try {
    // Soft deletion removes login credentials/identities, retaining FK-linked data.
    const errors = [];
    const attempt = async (fn) => { try { await fn(); } catch { errors.push(true); } };
    await attempt(async () => check(await db.auth.admin.deleteUser(userId, true))); 
    const businesses = check(await db.from('business_profiles').select('id').eq('user_id', userId));
    for (const { id: businessId } of businesses || []) {
      const billing = check(await db.from('business_billing').select('*').eq('business_id', businessId).maybeSingle());
      if (billing) await attempt(() => providers.cancelBilling(billing));
      const items = check(await db.from('plaid_items').select('*').eq('business_id', businessId));
      for (const item of items || []) {
        await attempt(async () => {
          if (item.plaid_access_token) await providers.removePlaid(item);
          check(await db.from('plaid_items').update({ plaid_access_token: null, is_active: false, status: 'disconnected', disconnected_at: at }).eq('id', item.id));
        });
      }
      const tokens = check(await db.from('quickbooks_tokens').select('*').eq('business_id', businessId));
      for (const token of tokens || []) {
        await attempt(async () => {
          if (token.access_token || token.refresh_token) await providers.revokeQuickBooks(token);
          check(await db.from('quickbooks_tokens').update({ access_token: null, refresh_token: null, is_active: false, status: 'disconnected', disconnected_at: at }).eq('id', token.id));
        });
      }
    }
    if (errors.length) throw new Error('cleanup_retry_required');
    check(await db.from('account_closures').update({ state: 'complete', completed_at: at, lease_until: null, last_error: null }).eq('user_id', userId));
    return true;
  } catch {
    // Never persist raw provider errors (which can include tokens/passwords).
    check(await db.from('account_closures').update({ lease_until: null, last_error: 'cleanup_retry_required' }).eq('user_id', userId));
    return false;
  }
}

export async function requestAccountClosure({ userId, password, confirmation, db, verifyPassword }) {
  if (confirmation !== 'DELETE' || typeof password !== 'string' || !password || password.length > 1024) {
    throw Object.assign(new Error('Enter your password and type DELETE.'), { status: 400 });
  }
  const { data, error } = await db.auth.admin.getUserById(userId);
  if (error || !data?.user?.email || !(await verifyPassword(data.user.email, password, userId))) {
    throw Object.assign(new Error('Password verification failed.'), { status: 403 });
  }
  const result = await db.rpc('begin_account_closure', { p_user_id: userId });
  if (result.error) throw result.error;
  // Access is already fenced transactionally. Remove credentials immediately;
  // the durable worker also retries this step if Auth is temporarily down.
  try { await db.auth.admin.deleteUser(userId, true); } catch { /* worker retries */ }
  return { ok: true, state: 'closing' };
}
