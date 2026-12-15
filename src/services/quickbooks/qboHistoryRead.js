import fetch from 'node-fetch';
import { qbApiBase } from '../../utils/qboEnv.js';

/** Bounded accounting-history reads. No provider mutations or token logging. */
export async function readQboHistoryEntity({ accessToken, realmId, entity, startDate, endDate, fetchImpl = fetch }) {
  const allowed = new Set(['Account', 'Item', 'Customer', 'Invoice', 'SalesReceipt', 'CreditMemo', 'Purchase', 'Bill', 'VendorCredit', 'RefundReceipt', 'JournalEntry', 'Deposit', 'Payment', 'BillPayment', 'Transfer']);
  if (!allowed.has(entity)) throw new Error('invalid_qbo_history_entity');
  if (startDate && (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate))) throw new Error('invalid_qbo_history_dates');
  const rows = [];
  for (let position = 1; ; position += 1000) {
    const where = startDate ? ` where TxnDate >= '${startDate}' and TxnDate <= '${endDate}'` : ' where Active in (true, false)';
    const query = `select * from ${entity}${where} STARTPOSITION ${position} MAXRESULTS 1000`;
    const response = await fetchImpl(`${qbApiBase}/v3/company/${encodeURIComponent(realmId)}/query?${new URLSearchParams({ query, minorversion: '75' })}`, {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' }, signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) throw new Error(`QuickBooks history ${entity} read failed (${response.status})`);
    const body = await response.json();
    if (body.Fault || !body.QueryResponse) throw new Error('invalid_qbo_history_response');
    const page = body.QueryResponse[entity] || [];
    if (!Array.isArray(page)) throw new Error('invalid_qbo_history_page');
    rows.push(...page);
    if (page.length < 1000) return rows;
  }
}
