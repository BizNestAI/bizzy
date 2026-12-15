import fetch from 'node-fetch';
import { withQuickBooksAuth } from '../quickbooksTokenService.js';
import { qbApiBase, qboEnvName } from '../../utils/qboEnv.js';
import { normalizeQboPurchaseExpenseRow } from '../jobCosting/qboJobCostingSyncService.js';
import { dataUnavailableError } from './taxErrors.js';

// Refresh only unresolved machine evidence. Never write to QuickBooks or change
// a saved customer/operator tax decision. Normal classification follows this read.
export async function refreshUnresolvedTaxPurchaseEvidence({ supabase, businessId, taxYear, authRunner = withQuickBooksAuth, fetchImpl = fetch, now = new Date() }) {
  const pending = await supabase.from('transaction_tax_classifications')
    .select('transaction_id,tax_category,user_override,cpa_override,classification_status')
    .eq('business_id', businessId).eq('tax_year', taxYear)
    .or('metadata->source_truth->>historicalQboPost.is.null,metadata->source_truth->>historicalQboPost.eq.false')
    .in('tax_category', ['unclassified', 'unresolved', 'unknown', 'needs_review'])
    .eq('classification_status', 'needs_review').limit(51);
  if (pending.error) throw pending.error;
  const ids = (pending.data || []).filter(row => !row.user_override && !row.cpa_override).map(row => row.transaction_id);
  if (!ids.length) return { refreshed: 0 };
  if (ids.length > 50) throw dataUnavailableError('More source transactions need updating than this refresh can safely process. Contact support.', { action: 'contact_support' });
  const receipts = await supabase.from('qbo_posted_transactions').select('transaction_id,qbo_txn_id,qbo_txn_type,realm_id,qbo_env,status')
    .eq('business_id', businessId).in('transaction_id', ids);
  if (receipts.error) throw receipts.error;
  const purchases = (receipts.data || []).filter(row => row.qbo_txn_type === 'Purchase' && row.realm_id && row.qbo_env === qboEnvName && /^\d+$/.test(String(row.qbo_txn_id)));
  if (!purchases.length) return { refreshed: 0 };
  return authRunner(businessId, async (accessToken, context) => {
    if (!context?.realmId || purchases.some(row => String(row.realm_id) !== String(context.realmId))) throw dataUnavailableError('QuickBooks source context changed. Reconnect QuickBooks before refreshing.', { action: 'contact_support' });
    const wanted = [...new Set(purchases.map(row => String(row.qbo_txn_id)))];
    const query = `select * from Purchase where Id in (${wanted.map(id => `'${id}'`).join(',')}) MAXRESULTS 1000`;
    const response = await fetchImpl(`${qbApiBase}/v3/company/${encodeURIComponent(context.realmId)}/query?${new URLSearchParams({ query, minorversion: '75' })}`, {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' }, signal: AbortSignal.timeout(12000),
    });
    if (!response.ok) throw dataUnavailableError('QuickBooks transaction details could not be refreshed. Try again.', { action: 'retry' });
    const body = await response.json();
    const rows = body?.QueryResponse?.Purchase;
    if (!Array.isArray(rows) || rows.length !== wanted.length || new Set(rows.map(row => String(row.Id))).size !== wanted.length || rows.some(row => !wanted.includes(String(row.Id)))) throw dataUnavailableError('QuickBooks did not return all requested transaction details. No source snapshots were replaced.', { action: 'retry' });
    const payload = rows.map(purchase => normalizeQboPurchaseExpenseRow({ businessId, realmId: String(context.realmId), purchase, now }));
    const saved = await supabase.from('qbo_expense_transactions').upsert(payload, { onConflict: 'business_id,realm_id,qbo_entity_type,qbo_entity_id' });
    if (saved.error) throw saved.error;
    return { refreshed: rows.length };
  });
}
