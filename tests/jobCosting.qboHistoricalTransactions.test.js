/* global process */
import test from 'node:test';
import assert from 'node:assert/strict';
process.env.SUPABASE_URL ||= 'http://127.0.0.1:54321';
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test-service-role-key';
const { normalizeHistoricalDocument: normalize, historyStartDate, syncHistoricalJobTransactions, HISTORICAL_ENTITIES } = await import('../src/services/jobCosting/qboHistoricalTransactions.js');
const { getTransactionRoleMeta, getJobRevenueBasisView } = await import('../src/pages/LeadsJobs/jobCostingUiModel.js');
const accounts = [{ Id: 'income', AccountType: 'Income', Name: 'Services' }, { Id: 'cost', AccountType: 'Cost of Goods Sold', Name: 'Materials' }, { Id: 'bank', AccountType: 'Bank', Name: 'Checking' }];
const items = [{ Id: 'service', IncomeAccountRef: { value: 'income' } }];
const now = new Date('2026-12-15T12:00:00Z');
const expense = amount => ({ Amount: amount, DetailType: 'AccountBasedExpenseLineDetail', AccountBasedExpenseLineDetail: { AccountRef: { value: 'cost' } } });
const sale = amount => ({ Amount: amount, DetailType: 'SalesItemLineDetail', SalesItemLineDetail: { ItemRef: { value: 'service' } } });
const doc = (entity, lines, extra = {}) => normalize({ businessId: 'business', realmId: 'realm', entity, document: { Id: '42', TxnDate: '2026-11-01', Line: lines, ...extra }, accounts, items, now });

test('historical invoices and expenses contribute from their posted GL lines', () => {
  assert.equal(doc('Invoice', [sale(1500)]).revenue_minor, 150000);
  const purchase = doc('Purchase', [expense(300), { Amount: 500, AccountBasedExpenseLineDetail: { AccountRef: { value: 'bank' } } }]);
  assert.equal(purchase.cost_minor, 30000);
  assert.equal(purchase.revenue_minor, 0);
  assert.equal(doc('Bill', [expense(300)]).cost_minor, 30000);
  assert.equal(doc('Purchase', [expense(300)], { Credit: true }).cost_minor, -30000);
  assert.equal(doc('CreditMemo', [sale(150)]).revenue_minor, -15000);
  assert.equal(doc('VendorCredit', [expense(75)]).cost_minor, -7500);
  assert.equal(doc('Invoice', [sale(150)], { ExchangeRate: 2 }).revenue_minor, 30000);
});

test('stable identities isolate businesses, realms and entity types', () => {
  const invoice = doc('Invoice', [sale(10)]);
  assert.equal(invoice.id, doc('Invoice', [sale(20)]).id);
  assert.notEqual(invoice.id, doc('SalesReceipt', [sale(10)]).id);
  const other = normalize({ businessId: 'foreign', realmId: 'realm', entity: 'Invoice', document: { Id: '42', TxnDate: '2026-11-01', Line: [sale(10)] }, accounts, items, now });
  assert.notEqual(invoice.id, other.id);
});

test('voids, balance-sheet lines and settlement payments do not fabricate profitability', () => {
  assert.equal(doc('Invoice', [sale(100)], { status: 'Voided' }).status, 'inactive');
  assert.equal(doc('Invoice', [sale(100)], { Active: false }).revenue_minor, 0);
  assert.equal(doc('Purchase', [{ Amount: 500, AccountBasedExpenseLineDetail: { AccountRef: { value: 'bank' } } }]).cost_minor, 0);
  assert.equal(doc('Payment', []).revenue_minor, 0);
  assert.equal(doc('BillPayment', []).cost_minor, 0);
  assert.ok(!HISTORICAL_ENTITIES.includes('Estimate'));
  assert.equal(doc('Deposit', [{ Amount: 100, LinkedTxn: [{ TxnId: 'invoice' }], DepositLineDetail: { AccountRef: { value: 'income' } } }]).revenue_minor, 0);
  assert.equal(doc('Deposit', [{ Amount: 100, DepositLineDetail: { AccountRef: { value: 'income' } } }]).revenue_minor, 10000);
});

test('journal signs, grouped sales and discounts preserve net contributions', () => {
  const journal = doc('JournalEntry', [{ Amount: 200, JournalEntryLineDetail: { AccountRef: { value: 'income' }, PostingType: 'Credit' } }, { Amount: 50, JournalEntryLineDetail: { AccountRef: { value: 'cost' }, PostingType: 'Credit' } }]);
  assert.equal(journal.revenue_minor, 20000);
  assert.equal(journal.cost_minor, -5000);
  const invoice = doc('Invoice', [{ GroupLineDetail: { Line: [sale(100)] } }, { Amount: 10, DetailType: 'DiscountLineDetail', DiscountLineDetail: { DiscountAccountRef: { value: 'income' } } }]);
  assert.equal(invoice.revenue_minor, 9000);
});

test('history import uses the inclusive 365 day window and refreshes invoice suggestions', async () => {
  const calls = [], saves = [];
  let candidatesCalled = false, taxPublished = false;
  const taxEntities = [];
  const result = await syncHistoricalJobTransactions({ businessId: 'business', now, trackImport: ({run}) => run(async () => {}),
    db: { rpc: async (name, args) => { saves.push({ name, args }); return { error: null }; } },
    transport: { realmId: 'realm', fetchAll: async request => {
      calls.push(request);
      if (request.entity === 'Account') return accounts;
      if (request.entity === 'Item') return items;
      if (request.entity === 'Invoice') return [{ Id: '42', TxnDate: '2026-11-01', Line: [sale(100)] }, { Id: 'too-old', TxnDate: '2025-01-01', Line: [sale(100)] }];
      return [];
    } },
    persistTaxHistory: async args => { taxEntities.push(args); },
    publishTaxHistory: async args => { taxPublished = true; assert.equal(args.taxYear, 2026); },
    syncCandidates: async args => { candidatesCalled = true; assert.equal((await args.qboTransport.fetchAll({ entity: 'Invoice' }))[0].Id, '42'); return { ok: true }; },
  });
  assert.equal(result.imported, 1);
  assert.equal(saves.length, HISTORICAL_ENTITIES.length);
  assert.equal(saves[0].args.p_start, '2025-12-16');
  assert.equal(saves[0].args.p_rows[0].revenue_minor, 10000);
  assert.equal(saves[0].args.p_business_id, 'business');
  assert.ok(candidatesCalled);
  assert.ok(taxPublished);
  assert.equal(taxEntities.length, HISTORICAL_ENTITIES.length);
  assert.ok(taxEntities.every(args => args.taxYear === 2026));
  assert.equal(calls.filter(row => row.entity === 'Payment').length, 1);
  assert.equal(historyStartDate(90, now), '2026-09-17');
  assert.equal(historyStartDate(180, now), '2026-06-19');
});

test('failed provider entity read does not replace its last good history', async () => {
  let writes = 0;
  await assert.rejects(syncHistoricalJobTransactions({ businessId: 'business', now, trackImport: ({run}) => run(async () => {}),
    transport: { realmId: 'realm', fetchAll: async ({ entity }) => { if (entity === 'Invoice') throw new Error('provider unavailable'); return []; } },
    db: { rpc: async () => { writes++; return { error: null }; } },
  }), /provider unavailable/);
  assert.equal(writes, 0);
});

test('UI treats posted cost credits as reducing costs and displays assigned profitability', () => {
  assert.equal(getTransactionRoleMeta({ financial_source: 'quickbooks_history', cost_minor: -10000 }).label, 'Cost credit');
  const view = getJobRevenueBasisView({ profitability_source: 'assigned_quickbooks_documents', revenue: 1500, job_costing_revenue: 9999 });
  assert.equal(view.amount, 1500);
  assert.equal(view.available, true);
});
