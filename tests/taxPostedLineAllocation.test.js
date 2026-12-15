import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizePostedTransactionForTax } from '../src/services/tax/taxTransactionNormalizer.js';
import { getPostedTransactionForTax, listTaxPostingSourceRows, getTaxClassificationSourceSnapshot } from '../src/services/tax/taxPostedTransaction.repository.js';
import { classifyNormalizedTransaction } from '../src/services/tax/taxClassificationEngine.js';
import { buildTaxGlAliasDeductionRules } from '../src/services/tax/taxGlAliasRules.js';
import { buildTaxDeductionsLifecycleProjection } from '../src/services/tax/taxDeductionsLifecycleProjection.js';
import { mapDeductionTransactionRow } from '../src/components/Tax/Deductions/deductionsWorkspaceViewModel.js';
import { __taxWorkspaceProjectionTestInternals as workspace } from '../src/services/tax/taxWorkspaceProjection.service.js';
import { createGroupedDecisionPreview, confirmGroupedDecisionPreview } from '../src/services/tax/taxGroupedDecisionPreview.service.js';

const bid = '11111111-1111-4111-8111-111111111111';
const account = (id, name, type, subtype) => ({ business_id: bid, realm_id: 'realm', qbo_env: 'production', qbo_account_id: id, name, account_type: type, account_subtype: subtype });
const accounts = [account('4', 'Uncategorized Expense', 'Expense'), account('clothing', 'Clothing', 'Expense'), account('principal', 'Car Loan', 'Long Term Liability', 'NotesPayable'), account('interest', 'Car Loan Interest', 'Expense', 'InterestPaid')];
const line = (id, amount, accountId) => ({ Id: id, Amount: amount, DetailType: 'AccountBasedExpenseLineDetail', AccountBasedExpenseLineDetail: { AccountRef: { value: accountId, name: accounts.find(a => a.qbo_account_id === accountId).name } } });
function fixture() {
  const store = { business_profiles: [{ id: bid }], bank_transactions: [], transaction_categorizations: [], qbo_posted_transactions: [], qbo_expense_transactions: [], qbo_accounts_cache: structuredClone(accounts), transaction_tax_classifications: [], tax_grouped_deduction_decision_previews: [] };
  for (let i = 0; i < 7; i++) {
    const id = `txn-${i}`, qboId = `qbo-${i}`, amount = i === 0 ? -112.30 : -517.55;
    store.bank_transactions.push({ id, business_id: bid, date: i === 0 ? '2026-06-21' : `2026-${String(i + 5).padStart(2,'0')}-01`, name: i === 0 ? 'Pacific Sunwear' : 'Alliant CU loan payment', amount, signed_amount: amount, direction: 'OUTFLOW', pending: false, is_archived: false });
    store.transaction_categorizations.push({ transaction_id: id, business_id: bid, status: 'posted', qbo_txn_id: qboId, qbo_txn_type: 'Purchase', suggested_qbo_account_id: '4', suggested_qbo_account_name: 'Uncategorized Expense', meta: { taxonomy_type: i ? 'split_transaction' : null } });
    store.qbo_posted_transactions.push({ transaction_id: id, business_id: bid, status: 'posted', realm_id: 'realm', qbo_env: 'production', qbo_txn_id: qboId, qbo_txn_type: 'Purchase', posted_at: '2026-09-01T00:00:00Z', response: { Id: qboId, Line: i ? [line('1',467.55,'principal'),line('2',50,'interest')] : [line('1',112.30,'4')] } });
    store.qbo_expense_transactions.push({ business_id: bid, realm_id: 'realm', qbo_env: 'production', qbo_entity_type: 'Purchase', qbo_entity_id: qboId, status: 'active', source_snapshot_at: '2026-12-02T12:00:00Z', source_snapshot: { purchase: { Id: qboId, Line: i ? [line('1',467.55,'principal'),line('2',50,'interest')] : [line('1',112.30,'clothing')] } } });
  }
  const rpcCalls = [];
  const db = { store, from(table) {
      if (table === "tax_transaction_bank_context") table = "bank_transactions";
    const filters = []; let inserted;
    const query = { select() { return this; }, eq(k,v) { filters.push(r => r[k] === v); return this; }, in(k,v) { filters.push(r => v.includes(r[k])); return this; },
      gt(k,v) { filters.push(r => r[k] > v); return this; }, gte(k,v) { filters.push(r => r[k] >= v); return this; }, lte(k,v) { filters.push(r => r[k] <= v); return this; },
      order() { return this; }, range() { return this; }, limit() { return this; }, abortSignal() { return this; },
      insert(row) { inserted = row; return this; }, async maybeSingle() { const r = await this; return { ...r, data: r.data[0] || null }; },
      then(resolve,reject) { if (inserted) { (store[table] ||= []).push(inserted); inserted = null; } return Promise.resolve({ data: (store[table] || []).filter(r => filters.every(fn => fn(r))), error: null }).then(resolve,reject); } };
    return query;
  }, async rpc(name,params) { if (name === "read_tax_posting_evidence") return { data: { catRows: store.transaction_categorizations.filter(row => row.business_id === params.p_business_id && params.p_ids.includes(row.transaction_id)), qboRows: store.qbo_posted_transactions.filter(row => row.business_id === params.p_business_id && params.p_ids.includes(row.transaction_id)) }, error: null }; rpcCalls.push({name,params}); return {data:{applied_count:params.p_items.length,classifications:params.p_items},error:null}; } };
  return { db, store, rpcCalls };
}
async function classifySources(db, rules = buildTaxGlAliasDeductionRules()) {
  const sources = await listTaxPostingSourceRows({ supabase: db, businessId: bid, taxYear: 2026 });
  for (const source of sources) {
    const result = await classifyNormalizedTransaction({ businessId: bid, taxYear: 2026, transaction: source, profile: {entity_type:'sole_proprietor'}, rules });
    db.store.transaction_tax_classifications.push({ id: `c-${result.transactionId}`, business_id: bid, transaction_id: result.transactionId, tax_year: 2026, transaction_date: result.transactionDate,
      source_qbo_account_id: result.metadata.source_qbo_account_id, source_qbo_account_name: result.metadata.source_qbo_account_name, source_qbo_txn_id: result.metadata.source_qbo_txn_id, source_qbo_txn_type: 'Purchase',
      tax_category: result.taxCategory, tax_treatment: result.taxTreatment, deductibility_status: result.deductibilityStatus, deductible_percent: result.deductiblePercent, book_amount: result.bookAmount,
      deductible_amount: result.deductibleAmount, nondeductible_amount: result.nondeductibleAmount, capitalizable_amount: result.capitalizableAmount, classification_status: result.classificationStatus,
      requires_review: result.requiresReview, source: result.source, rule_code: result.ruleCode, metadata: result.metadata });
  }
  return sources;
}
function publish(db) {
  const lifecycle = buildTaxDeductionsLifecycleProjection({ businessId:bid,taxYear:2026,rows:db.store.transaction_tax_classifications.map(row=>mapDeductionTransactionRow({...row,taxScopeDisposition:'expense_cogs_in_matrix'})) });
  const payload = workspace.buildPayload({ overview:{projection:{completeness:'complete'}},lifecycle,businessId:bid,taxYear:2026,sourceFingerprint:'source',generatedAt:'2026-12-02T12:00:00Z' });
  db.store.tax_workspace_projections = [{id:'projection',business_id:bid,tax_year:2026,projection_version:'tax-workspace-v2',status:'complete',source_fingerprint:'source',projection_data:payload}];
  return payload;
}

test('current Clothing and posted loan splits replace placeholder GLs without treating principal as expense', async () => {
  const {db,store}=fixture(); const sources=await classifySources(db);
  assert.equal(sources.find(r=>r.transactionId==='txn-0').qboAccountName,'Clothing');
  const loans=sources.filter(r=>r.transactionId!=='txn-0');
  assert.equal(loans.length,6); assert.equal(loans.reduce((sum,r)=>sum+Math.abs(r.signedAmount),0),300);
  assert.equal(loans.reduce((sum,r)=>sum+r.metadata.qbo_line_allocation.outsideDeductionsAmountCents,0),280530);
  for(const source of loans) { assert.equal(source.qboAccountName,'Car Loan Interest'); assert.equal(source.taxScopeDisposition,'expense_cogs_in_matrix'); assert.equal(source.metadata.qbo_line_allocation.lines[0].taxCategory,'liability_payment'); }
  for(const row of store.transaction_tax_classifications.filter(r=>r.transaction_id!=='txn-0')) {assert.equal(row.tax_category,'interest_expense');assert.equal(row.book_amount,-50);assert.equal(row.requires_review,true);}
  const payload=publish(db); assert.deepEqual(payload.questionGroups.map(g=>[g.qboAccountName,g.actionableTransactionCount]).sort(),[['Clothing',1]]);
  // Add an existing Clothing expense: Pacific joins that GL question, not an isolated vendor question.
  store.transaction_tax_classifications.push({...store.transaction_tax_classifications.find(r=>r.transaction_id==='txn-0'),id:'existing',transaction_id:'existing-clothing',book_amount:-20});
  assert.equal(publish(db).questionGroups.find(g=>g.qboAccountName==='Clothing').actionableTransactionCount,2);
});

test('unmapped interest-only GL question previews and saves its $300 basis, and rejects changed posted allocations', async () => {
  for(const actor of [{userId:'customer',source:'user'},{userId:'admin',source:'bizzi_operator',role:'operator',tenantMode:'admin_view',businessId:bid,capabilities:['admin_bookkeeping_write']}]) {
    const {db,store,rpcCalls}=fixture();await classifySources(db, buildTaxGlAliasDeductionRules().filter(rule=>rule.tax_category!=='interest_expense'));const payload=publish(db);
    const group=payload.questionGroups.find(g=>g.qboAccountName==='Car Loan Interest');
    const preview=await createGroupedDecisionPreview({supabase:db,businessId:bid,taxYear:2026,groupId:group.id,projectionId:'projection',sourceFingerprint:'source',actor});
    assert.equal(preview.actionableCount,6);assert.equal(Math.abs(preview.grossAmountCents),30000);assert.ok(preview.transactions.every(r=>r.signedAmount===-50));
    await confirmGroupedDecisionPreview({supabase:db,businessId:bid,taxYear:2026,actor,input:{previewId:preview.previewId,answer:'category_confirmation',taxCategory:'interest_expense',businessPurposeConfirmed:true,idempotencyKey:'interest-confirm-key-01'}});
    assert.equal(rpcCalls[0].name,'apply_grouped_tax_category_decision_from_preview');assert.equal(rpcCalls[0].params.p_items.reduce((sum,r)=>sum+Number(r.deductible_amount),0),300);
    store.qbo_expense_transactions[1].source_snapshot.purchase.Line=[line('1',457.55,'principal'),line('2',60,'interest')];
    await assert.rejects(confirmGroupedDecisionPreview({supabase:db,businessId:bid,taxYear:2026,actor,input:{previewId:preview.previewId,answer:'category_confirmation',taxCategory:'interest_expense',businessPurposeConfirmed:true,idempotencyKey:'interest-confirm-key-02'}}),e=>e.code==='scope_account_changed');
  }
});

test('latest source fingerprints schedule reclassification, and tenant/env/realm/older snapshots cannot override a receipt', async () => {
  const {db,store}=fixture();await classifySources(db);
  let snapshot=await getTaxClassificationSourceSnapshot({supabase:db,businessId:bid,taxYear:2026});assert.equal(snapshot.transactionIds.length,0);
  store.qbo_expense_transactions[0].source_snapshot.purchase.Line=[line('1',112.30,'4')];
  snapshot=await getTaxClassificationSourceSnapshot({supabase:db,businessId:bid,taxYear:2026});assert.deepEqual(snapshot.transactionIds,['txn-0']);
  for(const patch of [{business_id:'other'},{realm_id:'other'},{qbo_env:'sandbox'},{source_snapshot_at:'2026-01-01T00:00:00Z'}]) {
    Object.assign(store.qbo_expense_transactions[0],{business_id:bid,realm_id:'realm',qbo_env:'production',source_snapshot_at:'2026-12-02T12:00:00Z',source_snapshot:{purchase:{Line:[line('1',112.30,'clothing')]}}},patch);
    const source=await getPostedTransactionForTax({supabase:db,businessId:bid,transactionId:'txn-0'});assert.equal(source.qboAccountName,'Uncategorized Expense');
  }
});

test('unsupported or unbalanced allocations never collapse to the stale Uncategorized placeholder', () => {
  for(const lines of [[line('1',467.55,'principal'),line('2',49,'interest')],[line('1',467.55,'clothing'),line('2',50,'interest')]]) {
    const normalized=normalizePostedTransactionForTax({bankTransaction:{id:'t',signed_amount:-517.55},categorization:{suggested_qbo_account_id:'4',suggested_qbo_account_name:'Uncategorized Expense'},qboPostedTransaction:{response:{Line:lines},taxAccounts:Object.fromEntries(accounts.map(r=>[r.qbo_account_id,r]))}});
    assert.ok(normalized.metadata.qbo_line_allocation.error);assert.equal(normalized.qboAccountId,null);assert.equal(normalized.qboAccountName,null);
  }
});

test('old Uncategorized question cannot confirm whole loan payments before reclassification finishes', async () => {
  const {db,store,rpcCalls}=fixture();await classifySources(db);
  for(const row of store.transaction_tax_classifications) Object.assign(row,{source_qbo_account_id:'4',source_qbo_account_name:'Uncategorized Expense',tax_category:'unclassified',tax_treatment:{type:'unclassified'},
    book_amount:row.transaction_id==='txn-0'?-112.30:-517.55,metadata:{transaction_source_fingerprint:'old-placeholder',taxonomy_type:'split_transaction'}});
  const payload=publish(db);
  assert.equal(payload.questionGroups.length,0);
  await assert.rejects(createGroupedDecisionPreview({supabase:db,businessId:bid,taxYear:2026,groupId:'legacy-uncategorized-question',projectionId:'projection',sourceFingerprint:'source',actor:{userId:'customer',source:'user'}}),e=>e.code==='grouped_decision_group_not_found');
  assert.equal(rpcCalls.length,0);assert.equal(store.tax_grouped_deduction_decision_previews.length,0);
});

test('liability-only payment stays outside the matrix; payment AccountRef is never used as expense GL', async () => {
  const {db,store}=fixture();
  store.qbo_expense_transactions[1].source_snapshot.purchase.Line=[line('1',517.55,'principal')];
  store.qbo_expense_transactions[1].source_snapshot.purchase.AccountRef={value:'checking',name:'Checking'};
  const source=await getPostedTransactionForTax({supabase:db,businessId:bid,transactionId:'txn-1'});
  assert.equal(source.qboAccountName,'Car Loan');assert.equal(source.taxScopeDisposition,'refund_credit_or_asset_not_deduction');
  for(const patch of [{status:'deleted'},{source_snapshot:{}},{source_snapshot:{purchase:{Id:'wrong-purchase',Line:[line('1',112.30,'clothing')]}}}]) {
    const {db:bad,store:badStore}=fixture();Object.assign(badStore.qbo_expense_transactions[0],patch);
    const row=await getPostedTransactionForTax({supabase:bad,businessId:bid,transactionId:'txn-0'});
    assert.equal(row.qboAccountId,null);assert.equal(row.taxScopeDisposition,'incomplete_or_unresolved');
  }
});

test('deposit lines retain the income scope and a zero interest line keeps a zero expense basis', async () => {
  const deposit=normalizePostedTransactionForTax({bankTransaction:{id:'income',signed_amount:100,direction:'INFLOW'},categorization:{final_qbo_account_id:'income',final_qbo_account_name:'Sales'},qboPostedTransaction:{qbo_txn_type:'Deposit',response:{Line:[{Amount:100,DetailType:'DepositLineDetail'}]}}});
  assert.equal(deposit.qboAccountName,'Sales');assert.equal(deposit.metadata.qbo_line_allocation,undefined);
  const {db,store}=fixture();store.qbo_expense_transactions[1].source_snapshot.purchase.Line=[line('1',517.55,'principal'),line('2',0,'interest')];
  const zero=await getPostedTransactionForTax({supabase:db,businessId:bid,transactionId:'txn-1'});assert.equal(zero.signedAmount,0);assert.equal(zero.qboAccountName,'Car Loan Interest');
});
