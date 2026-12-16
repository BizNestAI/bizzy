import { trackTransactionImport } from "../quickbooks/qboTransactionImportProgress.js";
import { readQboHistoryEntity as queryAll } from "../quickbooks/qboHistoryRead.js";
import { historyStartDate } from "../../utils/jobCostingHistory.js";
export { historyStartDate } from "../../utils/jobCostingHistory.js";
import { runQboJobCostingSync } from "./qboJobCostingSyncService.js";
import crypto from 'node:crypto';
import fetch from 'node-fetch';
import { supabase as defaultDb } from '../supabaseAdmin.js';
import { withQuickBooksAuth } from '../quickbooksTokenService.js';
import { qboEnvName } from '../../utils/qboEnv.js';
import { isRevenueAccountType, isCostAccountType } from './accountClassification.js';

// Accounting documents only. Settlement entities are visible but have zero
// independent revenue/cost contribution, so their documents are counted once.
export const HISTORICAL_ENTITIES = ['Invoice', 'SalesReceipt', 'CreditMemo', 'Purchase', 'Bill', 'VendorCredit', 'RefundReceipt', 'JournalEntry', 'Deposit', 'Payment', 'BillPayment', 'Transfer'];
function stableId(identity) {
  const hex = crypto.createHash('sha256').update(identity).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function normalizeHistoricalDocument({ businessId, realmId, entity, document, accounts = [], items = [], now = new Date() }) {
  const accountMap = new Map(accounts.map(row => [String(row.Id), row]));
  const itemMap = new Map(items.map(row => [String(row.Id), row]));
  let revenue = 0;
  let cost = 0;
  const glAccounts = new Map();
  const deleted = document.Active === false || ['deleted', 'void', 'voided'].includes(String(document.status || document.TxnStatus || '').toLowerCase());
  const credit = ['CreditMemo', 'VendorCredit', 'RefundReceipt'].includes(entity) ? -1 : 1;
  const flattenLines = lines => lines.flatMap(line => line.GroupLineDetail?.Line ? flattenLines(line.GroupLineDetail.Line) : [line]);
  for (const line of flattenLines(document.Line || [])) {
    const detail = line.AccountBasedExpenseLineDetail || line.ItemBasedExpenseLineDetail || line.SalesItemLineDetail || line.JournalEntryLineDetail || line.DepositLineDetail || line.DiscountLineDetail;
    if (!detail || (entity === 'Deposit' && line.LinkedTxn?.length)) continue;
    const item = itemMap.get(String(detail.ItemRef?.value));
    const ref = detail.AccountRef || detail.ItemAccountRef || detail.DiscountAccountRef || (['Invoice', 'SalesReceipt', 'CreditMemo', 'RefundReceipt'].includes(entity) ? item?.IncomeAccountRef : (item?.Type === "Inventory" ? item?.AssetAccountRef : item?.ExpenseAccountRef));
    const account = accountMap.get(String(ref?.value));
    // Never silently turn an unresolved expense or income line into a zero-cost
    // assignment. Keep the last good snapshot if its chart/item mapping is missing.
    if ((ref?.value && !account) || (detail.ItemRef?.value && !item && !detail.AccountRef && !detail.ItemAccountRef)) {
      throw new Error(`Unresolved QuickBooks account/item on ${entity} ${document.Id}`);
    }
    if (!account) continue;
    const isRevenue = isRevenueAccountType(account.AccountType);
    const isCost = isCostAccountType(account.AccountType);
    if (!isRevenue && !isCost) continue;
    let amount = Math.round(Number(line.Amount || 0) * Number(document.ExchangeRate || 1) * 100) * credit;
    if (line.DetailType === 'DiscountLineDetail') amount = -Math.abs(amount);
    if (entity === 'JournalEntry') amount *= detail.PostingType === (isRevenue ? 'Credit' : 'Debit') ? 1 : -1;
    if (entity === 'Purchase' && document.Credit) amount = -amount;
    if (isRevenue) revenue += amount;
    if (isCost) cost += amount;
    glAccounts.set(String(account.Id), { id: String(account.Id), name: account.Name, type: account.AccountType });
  }
  const identity = `${businessId}:${qboEnvName}:${realmId}:${entity}:${document.Id}`;
  return {
    id: stableId(identity), business_id: businessId, realm_id: String(realmId), qbo_env: qboEnvName,
    qbo_txn_type: entity, qbo_txn_id: String(document.Id), date: document.TxnDate,
    vendor: document.EntityRef?.name || document.VendorRef?.name || document.CustomerRef?.name || '',
    description: (document.Line || []).map(line => line.Description).filter(Boolean).join(' · ') || document.PrivateNote || document.DocNumber || entity,
    revenue_minor: deleted ? 0 : revenue, cost_minor: deleted ? 0 : cost,
    amount_minor: document.TotalAmt === undefined && document.Amount === undefined ? Math.abs(revenue - cost) : Math.round(Math.abs(Number(document.TotalAmt ?? document.Amount)) * Number(document.ExchangeRate || 1) * 100),
    gl_accounts: [...glAccounts.values()], currency: document.CurrencyRef?.value || null,
    status: deleted ? 'inactive' : 'posted',
    source_updated_at: document.MetaData?.LastUpdatedTime || now.toISOString(), updated_at: now.toISOString(),
  };
}

// Only GET requests reach QuickBooks. Persist completed entity snapshots locally;
// a failed page never removes the previous successful history for that entity.
export async function syncHistoricalJobTransactions({ businessId, db = defaultDb, now = new Date(), fetchImpl = fetch, transport = null, syncCandidates = runQboJobCostingSync, persistTaxHistory, publishTaxHistory, trackImport = trackTransactionImport } = {}) {
  const run = async (accessToken, context, onProgress) => {
    const realmId = transport?.realmId || context.realmId;
    if (!realmId) throw new Error('quickbooks_realm_id_missing');
    await onProgress({ realm_id: String(realmId) });
    const startDate = [historyStartDate(365, now), `${now.getUTCFullYear()}-01-01`].sort()[0];
    const taxYear = now.getUTCFullYear();
    const { persistTaxHistoryEntity, publishImportedTaxHistory } = await import("../tax/taxQboHistory.service.js");
    const endDate = now.toISOString().slice(0, 10);
    const read = (entity, dated = true) => transport
      ? transport.fetchAll({ entity, startDate: dated ? startDate : null, endDate })
      : queryAll({ accessToken, realmId, entity, startDate: dated ? startDate : null, endDate, fetchImpl });
    const [accounts, items, customers] = await Promise.all([read('Account', false), read('Item', false), read('Customer', false)]);
    const candidateDocuments = { Customer: customers };
    let imported = 0;
    for (const entity of HISTORICAL_ENTITIES) {
      const documents = await read(entity);
      if (['Invoice', 'SalesReceipt', 'CreditMemo'].includes(entity)) candidateDocuments[entity] = documents;
      const payload = documents.filter(doc => doc.Id && doc.TxnDate >= startDate && doc.TxnDate <= endDate)
        .map(document => normalizeHistoricalDocument({ businessId, realmId, entity, document, accounts, items, now }));
      // Keep a complete replacement per entity atomic, including tombstones for
      // deleted/voided documents absent from QuickBooks query results.
      const { error } = await db.rpc('replace_job_costing_qbo_history_entity', {
        p_business_id: businessId, p_realm_id: String(realmId), p_qbo_env: qboEnvName,
        p_entity: entity, p_start: startDate, p_end: endDate, p_snapshot_at: now.toISOString(), p_rows: payload,
      });
      if (error) throw error;
      imported += payload.length;
      await (persistTaxHistory || persistTaxHistoryEntity)({ db, businessId, realmId, taxYear, entity, documents, accounts, items, now });
      await onProgress({ completed: HISTORICAL_ENTITIES.indexOf(entity) + 1 });
    }
    await onProgress({ stage: "job_suggestions" });
    const candidates = await syncCandidates({ businessId, db, now, mode: 'backfill',
      qboTransport: { realmId, fetchAll: ({ entity }) => candidateDocuments[entity] || [] } });
    if (!candidates.ok) throw new Error('QuickBooks invoice job suggestions could not be refreshed');
    await onProgress({ stage: "tax_preparation" });
    await (publishTaxHistory || publishImportedTaxHistory)({ db, businessId, taxYear });
    return { imported, startDate, endDate, candidates: candidates.jobCandidates };
  };
  return trackImport({ db, businessId, total: HISTORICAL_ENTITIES.length, run: onProgress =>
    transport ? run(null, {}, onProgress) : withQuickBooksAuth(businessId, (token, context) => run(token, context, onProgress)) });
}

export async function fetchHistoricalJobTransactions({ businessId, db = defaultDb, startDate = null, today = new Date().toISOString().slice(0, 10), includeInactive = false }) {
  const { data: connection, error: tokenError } = await db.from('quickbooks_tokens').select('realm_id').eq('business_id', businessId).eq('qbo_env', qboEnvName).eq('is_active', true).eq('status', 'active').order('created_at', { ascending: false }).limit(1).maybeSingle();
  if (tokenError) throw tokenError;
  if (!connection?.realm_id) return [];
  const rows = [];
  for (let from = 0; ; from += 500) {
    let query = db.from('job_costing_qbo_history').select('*').eq('business_id', businessId).eq('realm_id', String(connection.realm_id)).eq('qbo_env', qboEnvName).lte('date', today).order('id').range(from, from + 499);
    if (!includeInactive) query = query.eq('status', 'posted');
    if (startDate) query = query.gte('date', startDate);
    const { data, error } = await query;
    if (error) throw error;
    rows.push(...(data || []));
    if ((data || []).length < 500) break;
  }
  return rows.map(row => ({ ...row, transaction_id: row.id, amount: row.amount_minor === undefined ? (row.revenue_minor - row.cost_minor) / 100 : row.amount_minor / 100 * (['Purchase', 'Bill', 'BillPayment', 'RefundReceipt'].includes(row.qbo_txn_type) ? -1 : 1),
    direction: row.revenue_minor ? 'INFLOW' : 'OUTFLOW', financial_source: 'quickbooks_history',
    final_qbo_account_id: row.gl_accounts?.length === 1 ? row.gl_accounts[0].id : null,
    final_qbo_account_name: row.gl_accounts?.map(account => account.name).join(' · '),
    memo: row.description, provider_identity: `${String(row.qbo_txn_type).toLowerCase()}:${row.qbo_txn_id}`,
  }));
}
