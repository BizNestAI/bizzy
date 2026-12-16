import { businessHasPaidEntitlement } from '../billing/entitledBusinesses.js';
import { createHash } from 'node:crypto';
import { qboEnvName } from '../../utils/qboEnv.js';
import { withQuickBooksAuth } from '../quickbooksTokenService.js';
import { readQboHistoryEntity } from '../quickbooks/qboHistoryRead.js';
import { isCostAccountType } from '../jobCosting/accountClassification.js';
import { normalizeQboGlAccountKey } from './taxQboGlNormalizer.js';
import { refreshUnresolvedTaxPurchaseEvidence } from './taxPurchaseEvidenceRefresh.service.js';

export const TAX_HISTORY_ENTITIES = ['Purchase', 'Bill', 'VendorCredit', 'JournalEntry', 'Deposit', 'RefundReceipt', 'CreditMemo'];
function sourceId(value) {
  const h = createHash('sha256').update(value).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
export function normalizeTaxHistoryDocument({ businessId, realmId, entity, document, accounts = [], items = [], now = new Date() }) {
  if (!businessId || !realmId || !document?.Id || !/^\d{4}-\d{2}-\d{2}$/.test(document.TxnDate || '')) throw new Error('tax_history_document_unresolved');
  const chart = new Map(accounts.map(row => [String(row.Id), row]));
  const catalog = new Map(items.map(row => [String(row.Id), row]));
  const flatten = lines => lines.flatMap(line => line.GroupLineDetail?.Line ? flatten(line.GroupLineDetail.Line) : [line]);
  const deleted = document.Active === false || ['void','voided','deleted'].includes(String(document.status || document.TxnStatus || '').toLowerCase());
  const rows = [];
  for (const line of flatten(document.Line || [])) {
    const d = line.AccountBasedExpenseLineDetail || line.ItemBasedExpenseLineDetail || line.JournalEntryLineDetail || line.DepositLineDetail || line.SalesItemLineDetail;
    if (!d || (entity === 'Deposit' && line.LinkedTxn?.length)) continue;
    const item = catalog.get(String(d.ItemRef?.value));
    const ref = d.AccountRef || d.ItemAccountRef || (item?.Type === 'Inventory' ? item.AssetAccountRef : item?.ExpenseAccountRef);
    const account = chart.get(String(ref?.value));
    if ((ref?.value && !account) || (d.ItemRef?.value && !item && !d.AccountRef && !d.ItemAccountRef)) throw new Error('tax_history_account_unresolved');
    if (!account || !isCostAccountType(account.AccountType)) continue;
    if (!line.Id || !Number.isFinite(Number(line.Amount)) || !Number.isFinite(Number(document.ExchangeRate || 1))) throw new Error('tax_history_line_unresolved');
    let cents = Math.round(Number(line.Amount) * Number(document.ExchangeRate || 1) * 100);
    if (entity === 'VendorCredit' || (entity === 'Purchase' && document.Credit)) cents = -cents;
    if (entity === 'JournalEntry' && d.PostingType === 'Credit') cents = -cents;
    if (entity === 'Deposit') cents = -cents;
    if (!cents) continue;
    const id = sourceId(`tax-history:${businessId}:${qboEnvName}:${realmId}:${entity}:${document.Id}:${line.Id}`);
    const signed = -cents / 100;
    const vendor = document.EntityRef?.name || document.VendorRef?.name || document.CustomerRef?.name || '';
    const name = line.Description || document.PrivateNote || document.DocNumber || entity;
    const normalized = {
      transactionId: id, businessId, transactionDate: document.TxnDate, postedAt: document.MetaData?.CreateTime || now.toISOString(),
      description: name, originalName: name, merchantName: vendor, counterpartyName: vendor,
      amount: signed, signedAmount: signed, absoluteAmount: Math.abs(signed), direction: signed < 0 ? 'OUTFLOW' : 'INFLOW',
      qboTxnId: String(document.Id), qboTxnType: entity, qboLineId: String(line.Id),
      qboAccountId: String(account.Id), qboAccountName: account.Name, qboAccountType: account.AccountType, qboAccountSubtype: account.AccountSubType || null,
      normalizedQboAccountName: normalizeQboGlAccountKey(account.Name), normalizedQboAccountType: normalizeQboGlAccountKey(account.AccountType),
      normalizedQboAccountSubtype: normalizeQboGlAccountKey(account.AccountSubType), bookkeepingCategory: account.Name,
      qboPostStatus: 'posted', sourceWarnings: [], sourceTruth: { historicalQboPost: true, receiptBackedBizziPost: false },
      metadata: { source_kind: 'quickbooks_history', realm_id: String(realmId), qbo_env: qboEnvName, qbo_line_id: String(line.Id), qbo_account_type: account.AccountType, qbo_account_subtype: account.AccountSubType || null },
      rawRefs: { historicalQboLineId: id }, pending: false, isArchived: deleted,
    };
    rows.push({ id, business_id: businessId, realm_id: String(realmId), qbo_env: qboEnvName,
      qbo_txn_type: entity, qbo_txn_id: String(document.Id), qbo_line_id: String(line.Id), date: document.TxnDate,
      bank_context: { id, business_id: businessId, date: document.TxnDate, name, merchant_name: vendor, counterparty_name: vendor,
        signed_amount: signed, amount: signed, direction: normalized.direction, pending: false, is_archived: deleted,
        created_at: now.toISOString(), raw: { tax_source_kind: 'quickbooks_history', tax_history: normalized } },
      status: deleted ? 'inactive' : 'posted', source_updated_at: document.MetaData?.LastUpdatedTime || now.toISOString(), updated_at: now.toISOString(),
    });
  }
  return rows;
}

export async function persistTaxHistoryEntity({ db, businessId, realmId, taxYear, entity, documents, accounts, items, now = new Date() }) {
  if (!TAX_HISTORY_ENTITIES.includes(entity)) return { imported: 0 };
  const payload = documents.filter(doc => String(doc.TxnDate || '').startsWith(`${taxYear}-`))
    .flatMap(document => normalizeTaxHistoryDocument({ businessId, realmId, entity, document, accounts, items, now }));
  const { error } = await db.rpc('replace_tax_qbo_history_entity', { p_business_id: businessId, p_realm_id: String(realmId), p_qbo_env: qboEnvName,
    p_entity: entity, p_tax_year: Number(taxYear), p_snapshot_at: now.toISOString(), p_rows: payload });
  if (error) throw error;
  return { imported: payload.length };
}

export async function publishImportedTaxHistory({ db, businessId, taxYear }) {
  const { synchronizeTaxDataChange, TAX_CHANGE_TYPES } = await import('./taxChangeEvents.js');
  const result = await synchronizeTaxDataChange({ supabase: db, businessId, taxYear: Number(taxYear), changeType: TAX_CHANGE_TYPES.QBO_TRANSACTION_UPDATED,
    metadata: { source: 'quickbooks_tax_history', sourceRevision: new Date().toISOString() } });
  if (result.classificationStatus === 'classification_context_missing') throw Object.assign(new Error('Tax profile context is required.'), { code: 'tax_profile_required' });
  if (result.classificationStatus === 'suppressed_repeated_failure') throw Object.assign(new Error('Tax classification needs attention.'), { code: 'tax_classification_blocked' });
  return result;
}

export async function enqueueTaxHistoryImport({ db, businessId, taxYear }) {
  const { data: token, error } = await db.from('quickbooks_tokens').select('realm_id').eq('business_id', businessId).eq('qbo_env', qboEnvName).eq('is_active', true).eq('status', 'active').maybeSingle();
  if (error) throw error;
  if (!token?.realm_id) return { queued: false, reason: 'quickbooks_not_connected' };
  const queued = await db.from('tax_history_import_requests').insert({ business_id: businessId, tax_year: Number(taxYear), status: 'pending' }).select('id,status').single();
  if (queued.error?.code === '23505') return { queued: true, status: 'pending' };
  if (queued.error) throw queued.error;
  return { queued: true, ...queued.data };
}

export async function getTaxHistoryImportStatus({ db, businessId, taxYear, details = false }) {
  if (db.store) {
    const row = [...(db.store.tax_history_import_requests || [])]
      .filter(row => row.business_id === businessId && Number(row.tax_year) === Number(taxYear))
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))[0] || null;
    return details ? row : row?.status || null;
  }
  const { data, error } = await db.from('tax_history_import_requests').select(details ? 'status,stage,failure_stage,error_code,created_at' : 'status')
    .eq('business_id', businessId).eq('tax_year', Number(taxYear)).order('created_at', { ascending: false }).limit(1).maybeSingle();
  if (error) throw error;
  return details ? data : data?.status || null;
}

// Lightweight lifecycle read; never rebuild a source snapshot while polling.
export async function getTaxHistoryClassificationStatus({ db, businessId, taxYear }) {
  if (db.store) return [...(db.store.tax_classification_runs || [])]
    .filter(row => row.business_id === businessId && Number(row.tax_year) === Number(taxYear))
    .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))[0] || null;
  const { data, error } = await db.from('tax_classification_runs').select('id,status,last_error_code,created_at,started_at,updated_at,heartbeat_at,total_eligible,processed_count,queued_count,attempt_count,failed_count')
    .eq('business_id', businessId).eq('tax_year', Number(taxYear)).order('created_at', { ascending: false }).limit(1).maybeSingle();
  if (error) throw error;
  return data;
}

export async function importTaxYearHistory({ db, businessId, taxYear, now = new Date(), transport, fetchImpl, publish = publishImportedTaxHistory, refreshBankEvidence = refreshUnresolvedTaxPurchaseEvidence, onProgress = async () => {} }) {
  const year = Number(taxYear);
  if (!Number.isInteger(year) || year < 2000 || year > 2100) throw new Error('invalid_tax_year');
  const run = async (accessToken, context) => {
    const realmId = transport?.realmId || context.realmId;
    const endDate = [now.toISOString().slice(0, 10), `${year}-12-31`].sort()[0];
    const read = (entity, dated = true) => transport ? transport.fetchAll({ entity, startDate: dated ? `${year}-01-01` : null, endDate })
      : readQboHistoryEntity({ accessToken, realmId, entity, startDate: dated ? `${year}-01-01` : null, endDate, fetchImpl });
    await onProgress('chart_of_accounts');
    const [accounts, items] = await Promise.all([read('Account', false), read('Item', false)]);
    let imported = 0;
    for (const entity of TAX_HISTORY_ENTITIES) {
      await onProgress(`reading_${entity}`);
      const documents = await read(entity);
      await onProgress(`saving_${entity}`);
      imported += (await persistTaxHistoryEntity({ db, businessId, realmId, taxYear: year, entity, documents, accounts, items, now })).imported;
    }
    // Retain the existing targeted recovery of unresolved Bizzi posting evidence.
    // It runs off the browser request path and does not alter saved tax decisions.
    await onProgress('bank_evidence');
    let bankEvidenceRefreshDeferred = false;
    try { await refreshBankEvidence({ supabase: db, businessId, taxYear: year, now }); }
    catch (error) {
      // A bounded legacy repair must not prevent newly imported QBO lines
      // from being classified. Unresolved bank evidence retains its review state.
      bankEvidenceRefreshDeferred = true;
      console.warn('[tax-history] bank evidence refresh deferred', error?.code || 'source_refresh_failed');
    }
    await onProgress('classification_handoff');
    // Publication is idempotent (the classification queue uses source identity).
    // A transient read failure retries only this handoff, never provider reads.
    for (let attempt = 0; ; attempt++) {
      try { await publish({ db, businessId, taxYear: year }); break; }
      catch (error) {
        if (attempt >= 1 || !['57014', '40001', '40P01'].includes(String(error.code))) throw error;
      }
    }
    return { imported, bankEvidenceRefreshDeferred };
  };
  return transport ? run(null, {}) : withQuickBooksAuth(businessId, run);
}

export async function processTaxHistoryImports({ db, importHistory = importTaxYearHistory, isEntitled = businessHasPaidEntitlement }) {
  const { data, error } = await db.rpc('claim_tax_history_imports', { p_limit: 2 });
  if (error) throw error;
  for (const request of data || []) {
    let stage = 'authorization';
    const onProgress = async next => {
      stage = next;
      const saved = await db.from('tax_history_import_requests').update({ stage, updated_at: new Date().toISOString() })
        .eq('id', request.id).eq('attempts', request.attempts).eq('status', 'processing');
      if (saved.error) throw saved.error;
    };
    try {
      if (!(await isEntitled(request.business_id, { db }))) throw Object.assign(new Error('subscription_required'), { code: 'subscription_required' });
      await importHistory({ db, businessId: request.business_id, taxYear: request.tax_year, onProgress });
      const saved = await db.from('tax_history_import_requests').update({ status: 'completed', stage: 'complete', failure_stage: null, lease_until: null, error_code: null, updated_at: new Date().toISOString() }).eq('id', request.id).eq('attempts', request.attempts).eq('status', 'processing');
      if (saved.error) throw saved.error;
    } catch (cause) {
      console.warn('[tax-history-import]', { stage, code: String(cause.code || 'tax_history_import_failed').slice(0, 100) });
      const saved = await db.from('tax_history_import_requests').update({ status: 'failed', failure_stage: stage, lease_until: null, error_code: String(cause.code || 'tax_history_import_failed').slice(0, 100), updated_at: new Date().toISOString() }).eq('id', request.id).eq('attempts', request.attempts).eq('status', 'processing');
      if (saved.error) throw saved.error;
    }
  }
  return { processed: data?.length || 0 };
}
