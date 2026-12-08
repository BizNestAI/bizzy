/* global process, Buffer */
import Stripe from 'stripe';
import { Configuration, PlaidApi, PlaidEnvironments } from 'plaid';
import { resolveStoredPlaidAccessToken } from './plaid/plaidTokenCrypto.js';
import { resolveStoredQboToken } from './quickbooks/qboTokenCrypto.js';

export const accountClosureProviders = {
  async cancelBilling(row) {
    const requested = String(process.env.STRIPE_MODE || '').trim().toLowerCase();
    const activeMode = ['live','test'].includes(requested) ? requested : (process.env.NODE_ENV === 'production' ? 'live' : 'test');
    for (const mode of ['live', 'test']) {
      const customer = row[`stripe_customer_id_${mode}`] || (activeMode === mode ? row.stripe_customer_id : null);
      const subscription = row[`stripe_subscription_id_${mode}`] || (activeMode === mode ? row.stripe_subscription_id : null);
      if (!customer && !subscription) continue;
      const key = mode === 'live' ? process.env.STRIPE_SECRET_KEY : process.env.STRIPE_SECRET_KEY_TEST;
      if (!key) throw new Error('billing_credentials_missing');
      const stripe = new Stripe(key, { timeout: 20000, maxNetworkRetries: 1 });
      if (customer) {
        for await (const sub of stripe.subscriptions.list({ customer, status: 'all', limit: 100 })) {
          if (!['canceled', 'incomplete_expired'].includes(sub.status)) await stripe.subscriptions.cancel(sub.id);
        }
      } else {
        const sub = await stripe.subscriptions.retrieve(subscription);
        if (!['canceled', 'incomplete_expired'].includes(sub.status)) await stripe.subscriptions.cancel(sub.id);
      }
    }
  },
  async removePlaid(item) {
    const env = item.plaid_env;
    const secret = process.env[`PLAID_SECRET_${String(env).toUpperCase()}`] ||
      (env === process.env.PLAID_ENV ? process.env.PLAID_SECRET : null);
    if (!PlaidEnvironments[env] || !secret || !process.env.PLAID_CLIENT_ID) throw new Error('plaid_credentials_missing');
    const plaid = new PlaidApi(new Configuration({ basePath: PlaidEnvironments[env], baseOptions: {
      headers: { 'PLAID-CLIENT-ID': process.env.PLAID_CLIENT_ID, 'PLAID-SECRET': secret }, timeout: 20000,
    } }));
    const access_token = await resolveStoredPlaidAccessToken({ storedToken: item.plaid_access_token });
    try { await plaid.itemRemove({ access_token }); }
    catch (error) { if (error?.response?.data?.error_code !== 'ITEM_NOT_FOUND') throw error; }
  },
  async revokeQuickBooks(row) {
    const prefix = row.qbo_env === 'sandbox' ? 'QB_SANDBOX' : 'QB_PROD';
    const id = process.env[`${prefix}_CLIENT_ID`], secret = process.env[`${prefix}_CLIENT_SECRET`];
    if (!id || !secret) throw new Error('qbo_credentials_missing');
    const token = await resolveStoredQboToken({ storedToken: row.refresh_token || row.access_token });
    const response = await fetch('https://developer.api.intuit.com/v2/oauth2/tokens/revoke', {
      method: 'POST', signal: AbortSignal.timeout(20000),
      headers: { Authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token }),
    });
    if (!response.ok) throw new Error('qbo_revoke_failed');
  },
};
