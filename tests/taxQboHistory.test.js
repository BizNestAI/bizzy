/* global process */
import test from 'node:test';
import assert from 'node:assert/strict';
process.env.SUPABASE_URL ||= 'http://127.0.0.1:54321';
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test-only';
const { normalizeTaxHistoryDocument: normalize, importTaxYearHistory, processTaxHistoryImports, TAX_HISTORY_ENTITIES } = await import('../src/services/tax/taxQboHistory.service.js');
const { emptyTaxWorkspaceRecord, publicTaxWorkspaceProjection, __taxWorkspaceProjectionTestInternals: internals } = await import('../src/services/tax/taxWorkspaceProjection.service.js');
const { classifyNormalizedTransaction } = await import('../src/services/tax/taxClassificationEngine.js');
const { deriveTaxReconciliationScope } = await import('../src/services/tax/taxReconciliationBridge.js');
const { computeClassificationAmounts } = await import('../src/services/tax/taxClassificationAmounts.js');
const BUSINESS = '11111111-1111-4111-8111-111111111111';
const now = new Date('2026-12-15T12:00:00Z');
const accounts = [{ Id: 'software', Name: 'Software', AccountType: 'Expense', AccountSubType: 'DuesSubscriptions' },
  { Id: 'bank', Name: 'Checking', AccountType: 'Bank' }, { Id: 'materials', Name: 'Materials', AccountType: 'Cost of Goods Sold' }];
const line = (Id = '1', account = 'software', amount = 100) => ({ Id, Amount: amount, AccountBasedExpenseLineDetail: { AccountRef: { value: account } } });
const document = (extra = {}) => ({ Id: '42', TxnDate: '2026-01-01', Line: [line()], ...extra });
const rows = (extra = {}) => normalize({ businessId: BUSINESS, realmId: 'realm', entity: 'Purchase', document: document(), accounts, now, ...extra });

test('empty bootstrap is a complete, conserved, tenant/year-scoped workspace without a database write', () => {
  const record = emptyTaxWorkspaceRecord({ businessId: BUSINESS, taxYear: 2026 });
  const payload = publicTaxWorkspaceProjection(record.projection_data);
  assert.equal(payload.evaluatedTransactionCount, 0);
  assert.equal(payload.estimatedDeductibleAmount, 0);
  assert.equal(payload.initialization.state, 'not_initialized');
  assert.doesNotThrow(() => internals.validatePayload(record.projection_data));
  assert.equal(emptyTaxWorkspaceRecord({ businessId: BUSINESS, taxYear: 2026 }).id, record.id);
  assert.notEqual(emptyTaxWorkspaceRecord({ businessId: BUSINESS, taxYear: 2025 }).id, record.id);
  assert.notEqual(emptyTaxWorkspaceRecord({ businessId: 'other-business', taxYear: 2026 }).id, record.id);
});

test('history uses actual expense/COGS lines and stable scoped line identities, excluding balance-sheet and settlement lines', () => {
  const result = rows({ document: document({ Line: [line(), line('2', 'materials', 50), line('3', 'bank', 900)] }) });
  assert.equal(result.length, 2);
  assert.equal(result[0].bank_context.raw.tax_history.signedAmount, -100);
  assert.equal(result[1].bank_context.raw.tax_history.signedAmount, -50);
  assert.notEqual(result[0].id, result[1].id);
  assert.equal(rows({ document: document({ Line: [line('1', 'software', 200)] }) })[0].id, result[0].id);
  assert.notEqual(rows({ realmId: 'other-realm' })[0].id, result[0].id);
  assert.notEqual(rows({ businessId: 'other-business' })[0].id, result[0].id);
  assert.deepEqual(rows({ entity: 'Deposit', document: document({ Line: [{ Id: '1', Amount: 100, LinkedTxn: [{ TxnId: 'invoice' }], DepositLineDetail: { AccountRef: { value: 'software' } } }] }) }), []);
  assert.throws(() => rows({ document: document({ Line: [line('1', 'missing')] }) }), /account_unresolved/);
  assert.equal(rows({ document: document({ status: 'Voided' }) })[0].status, 'inactive');
});

test('historical GL rules classify costs and contra-expenses through the existing engine', async () => {
  const rule = { id: 'rule', rule_code: 'software', jurisdiction: 'federal', tax_year: 2026, is_active: true, tax_category: 'software_subscriptions', deductibility_status: 'fully_deductible', default_deductible_percent: 100,
    priority: 100, requires_review: false, support_level: 'verified', qbo_account_type: 'Expense', qbo_account_subtype: 'DuesSubscriptions', match_conditions: {}, treatment: { type: 'ordinary_expense' } };
  for (const credit of [false, true]) {
    const transaction = rows({ document: document({ Credit: credit }) })[0].bank_context.raw.tax_history;
    assert.equal(deriveTaxReconciliationScope(transaction).disposition, 'expense_cogs_in_matrix');
    const classification = await classifyNormalizedTransaction({ supabase: {}, businessId: BUSINESS, taxYear: 2026, transaction,
      profile: { id: 'profile', entity_type: 'sole_proprietor', tax_year: 2026, profile_status: 'complete' }, rules: [rule], memories: [] });
    assert.equal(classification.taxCategory, 'software_subscriptions');
    assert.equal(classification.deductibleAmount, 100);
    assert.equal(classification.classificationStatus, 'auto_classified');
    assert.equal(classification.bookAmount, credit ? 100 : -100);
    const amounts = computeClassificationAmounts({ signedAmount: transaction.signedAmount, direction: transaction.direction,
      historicalQboExpense: true, taxCategory: 'software_subscriptions', deductibilityStatus: 'fully_deductible', deductiblePercent: 100 });
    assert.equal(amounts.deductibleAmount, 100);
  }
});

test('selected-year import reads January through December, publishes once, and never calls a QuickBooks write', async () => {
  const calls = [], writes = [], publications = [];
  const result = await importTaxYearHistory({ businessId: BUSINESS, taxYear: 2024, now,
    db: { rpc: async (name, args) => { writes.push({ name, args }); return { error: null }; } },
    transport: { realmId: 'realm', fetchAll: async args => { calls.push(args); return args.entity === 'Account' ? accounts : args.entity === 'Purchase' ? [document({ TxnDate: '2024-01-01' }), document({ Id: 'out', TxnDate: '2023-12-31' })] : []; } },
    refreshBankEvidence: async args => { assert.equal(args.taxYear, 2024); },
    publish: async args => publications.push(args),
  });
  assert.equal(result.imported, 1);
  assert.equal(publications.length, 1);
  assert.equal(writes.length, TAX_HISTORY_ENTITIES.length);
  assert.ok(writes.every(row => row.name === 'replace_tax_qbo_history_entity'));
  assert.ok(calls.filter(row => TAX_HISTORY_ENTITIES.includes(row.entity)).every(row => row.startDate === '2024-01-01' && row.endDate === '2024-12-31'));
  assert.equal(writes[0].args.p_rows[0].date, '2024-01-01');
});

test('provider failures preserve the last successful entity and do not publish partial classification work', async () => {
  let writes = 0, published = false;
  await assert.rejects(importTaxYearHistory({ businessId: BUSINESS, taxYear: 2026, now,
    db: { rpc: async () => { writes++; return { error: null }; } },
    transport: { realmId: 'realm', fetchAll: async args => { if (args.entity === 'Purchase') throw Error('provider unavailable'); return []; } },
    publish: async () => { published = true; },
  }), /provider unavailable/);
  assert.equal(writes, 0);
  assert.equal(published, false);
});

test('bounded legacy bank repair cannot prevent imported history from reaching classification', async () => {
  let published = false;
  const result = await importTaxYearHistory({ businessId: BUSINESS, taxYear: 2026, now,
    db: { rpc: async () => ({ error: null }) }, transport: { realmId: 'realm', fetchAll: async () => [] },
    refreshBankEvidence: async () => { throw Object.assign(Error('repair limit'), { code: 'source_refresh_limit' }); },
    publish: async () => { published = true; },
  });
  assert.equal(published, true);
  assert.equal(result.bankEvidenceRefreshDeferred, true);
});

test('durable worker requires entitlement, records bounded failures, and fences stale lease completion', async () => {
  const updates = [], filters = [];
  const db = { rpc: async () => ({ data: [{ id: 'request', business_id: BUSINESS, tax_year: 2026, attempts: 2 }], error: null }),
    from: () => ({ update: value => { updates.push(value); return { eq(key, value) { filters.push([key, value]); return this; }, then(resolve) { return Promise.resolve({ error: null }).then(resolve); } }; } }) };
  let imported = false;
  await processTaxHistoryImports({ db, isEntitled: async () => false, importHistory: async () => { imported = true; } });
  assert.equal(imported, false);
  assert.equal(updates[0].status, 'failed');
  assert.ok(filters.some(([key, value]) => key === 'attempts' && value === 2));
  updates.length = 0;
  await processTaxHistoryImports({ db, isEntitled: async () => true, importHistory: async () => { imported = true; } });
  assert.equal(imported, true);
  assert.equal(updates[0].status, 'completed');
});


test('handoff timeout retries publication without rereading or resaving imported entities', async () => {
  let publications = 0, writes = 0; const stages = [], reads = [];
  await importTaxYearHistory({ businessId: BUSINESS, taxYear: 2026, now,
    db: { rpc: async () => { writes++; return { error: null }; } },
    transport: { realmId: 'realm', fetchAll: async ({entity}) => { reads.push(entity); return []; } },
    refreshBankEvidence: async () => {}, onProgress: async stage => stages.push(stage),
    publish: async () => { if (++publications === 1) throw Object.assign(Error('timeout'), {code:'57014'}); },
  });
  assert.equal(publications, 2);
  assert.equal(writes, TAX_HISTORY_ENTITIES.length);
  assert.equal(reads.length, TAX_HISTORY_ENTITIES.length + 2);
  assert.equal(stages.at(-1), 'classification_handoff');
  assert.ok(stages.includes('saving_Purchase'));
});

test('worker records exact failure stage, retains SQLSTATE and never reports failed publication as completed', async () => {
  const updates = [];
  const db = { rpc: async () => ({data:[{id:'request',business_id:BUSINESS,tax_year:2026,attempts:1}]}),
    from: () => ({ update(patch) { updates.push(patch); return {eq(){return this;}, then(resolve){return Promise.resolve({error:null}).then(resolve);} }; } }) };
  await processTaxHistoryImports({db, isEntitled: async () => true, importHistory: async ({onProgress}) => {
    await onProgress('classification_handoff'); throw Object.assign(Error('private database detail'), {code:'57014'});
  }});
  assert.equal(updates.at(-1).status, 'failed');
  assert.equal(updates.at(-1).failure_stage, 'classification_handoff');
  assert.equal(updates.at(-1).error_code, '57014');
  assert.ok(!JSON.stringify(updates).includes('private database detail'));
});
