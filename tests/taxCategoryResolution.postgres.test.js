import test from 'node:test';import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';import process from 'node:process';
import {vehicleDatabase} from './fixtures/vehicleDatabase.js';
import {buildGroupedDeductionDecisionFingerprint} from '../src/services/tax/taxGroupedDeductionDecisionFingerprint.js';
import {createGroupedDecisionPreview,confirmGroupedDecisionPreview} from '../src/services/tax/taxGroupedDecisionPreview.service.js';
import {buildTaxQuestionIdentity} from '../src/services/tax/taxQuestionSemanticIdentity.js';
import {buildTaxDeductionsLifecycleProjection} from '../src/services/tax/taxDeductionsLifecycleProjection.js';
import {mapDeductionTransactionRow} from '../src/components/Tax/Deductions/deductionsWorkspaceViewModel.js';
import {buildAndPersistTaxWorkspaceAfterDecision,__taxWorkspaceProjectionTestInternals as workspace} from '../src/services/tax/taxWorkspaceProjection.service.js';
const container=process.env.TAX_VEHICLE_TEST_CONTAINER;const B='11111111-1111-4111-8111-111111111111',U='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const lit=v=>v==null?'null':typeof v==='number'?String(v):`'${(typeof v==='object'?JSON.stringify(v):String(v)).replaceAll("'","''")}'${typeof v==='object'?'::jsonb':''}`;
for (const category of ['job_materials', 'business_meals']) for (const mode of ['customer', 'admin']) test(`${mode} ${category} category questions recategorize atomically with immutable history, projection reconciliation, stale scope and retry protections`,{skip:!container},async()=>{
 const actor=mode==='customer'?{userId:U,source:'user',role:'user'}:{userId:'cccccccc-cccc-4ccc-8ccc-cccccccccccc',source:'bizzi_operator',role:'admin',tenantMode:'admin_view',businessId:B,capabilities:['admin_bookkeeping_write']};
 const db=vehicleDatabase();try{
  // Apply the real operator constraint definitions absent from the older vehicle fixture snapshot.
  const operatorSchema=readFileSync('supabase/migrations/20261103120000_atomic_bizzi_operator_tax_decision.sql','utf8');
  const sourceStart=operatorSchema.indexOf('alter table public.transaction_tax_classifications');
  const sourceEnd=operatorSchema.indexOf('create or replace function',sourceStart);
  db.check(db.sql(operatorSchema.slice(sourceStart,sourceEnd)));
  const runItems=readFileSync('supabase/migrations/20261102120000_tax_classification_run_items_and_operator_authority.sql','utf8');
  db.check(db.sql(runItems.slice(runItems.lastIndexOf('alter table public.tax_classification_overrides\n  drop'))));

  const migration=readFileSync('supabase/migrations/20261105120000_tax_category_resolution.sql','utf8');db.check(db.sql(migration));db.check(db.sql(migration));
  const catalogMigration=readFileSync('supabase/migrations/20261202090000_tax_trades_category_catalog.sql','utf8');db.check(db.sql(catalogMigration));db.check(db.sql(catalogMigration));
  const authorityMigration=readFileSync('supabase/migrations/20261202100000_admin_tax_question_authority.sql','utf8');db.check(db.sql(authorityMigration));db.check(db.sql(authorityMigration));
  const defaultsMigration=readFileSync('supabase/migrations/20261205120000_gl_tax_category_defaults.sql','utf8');db.check(db.sql(defaultsMigration));db.check(db.sql(defaultsMigration));
  db.check(db.sql(readFileSync('supabase/migrations/20261221010000_tax_meals_category_review.sql','utf8')));
  db.check(db.sql('create view public.tax_transaction_bank_context as select * from public.bank_transactions; grant select on public.tax_transaction_bank_context to service_role;'));
  db.check(db.sql(`update public.transaction_tax_classifications set tax_category='unclassified',source_qbo_account_id='unknown',source_qbo_account_name='Entertainment',tax_treatment='{"type":"unclassified"}',deductibility_status='needs_review',deductible_percent=0,metadata='{}' where transaction_id in(select id from public.bank_transactions order by id limit 4);`));
  db.check(db.sql(`update public.transaction_tax_classifications set tax_category='business_meals',source_qbo_account_id='meals',source_qbo_account_name='Meals',tax_treatment='{"type":"business_meals","substantiation_required":true}',deductibility_status='partially_deductible',deductible_percent=50,metadata='{}' where transaction_id in(select id from public.bank_transactions order by id offset 4 limit 2);`));
  const query=(sql)=>{const r=db.sql(sql,'service_role');if(r.status)return {error:{code:(r.stderr.match(/ERROR:\s+([A-Z0-9]+)/)||[])[1],message:r.stderr}};return {data:r.stdout.trim()?JSON.parse(r.stdout.trim()):null,error:null};};
  const supabase={rpc(name,args){return query(`select to_jsonb(public.${name}(${Object.entries(args).map(([key,value])=>`${key} => ${lit(value)}`).join(',')}));`);},from(table){const filters=[];const chain={select(){return this;},eq(k,v){filters.push(`${k}=${lit(v)}`);return this;},in(k,v){filters.push(`${k} in (${v.map(lit).join(',')})`);return this;},gt(k,v){filters.push(`${k}>${lit(v)}`);return this;},gte(k,v){filters.push(`${k}>=${lit(v)}`);return this;},lte(k,v){filters.push(`${k}<=${lit(v)}`);return this;},limit(){return this;},abortSignal(){return this;},insert(row){return query(`insert into public.${table}(${Object.keys(row).join(',')}) values(${Object.values(row).map(lit).join(',')});`);},order(){return this;},range(){return this;},then(resolve){return Promise.resolve(query(`select coalesce(jsonb_agg(t),'[]'::jsonb) from public.${table} t ${filters.length?'where '+filters.join(' and '):''};`)).then(resolve);},maybeSingle(){return query(`select to_jsonb(t) from public.${table} t where ${filters.join(' and ')} limit 1;`);}};return chain;}};
  const rows=query(`select jsonb_agg(c) from public.transaction_tax_classifications c where tax_category='unclassified';`).data;
  const identity=buildTaxQuestionIdentity({businessId:B,taxYear:2026,decisionType:'category_confirmation',row:{qboAccountId:'unknown',taxCategory:'unclassified',taxTreatment:'unclassified',metadata:{}}});
  const ids=rows.map(r=>r.transaction_id).sort();
  const allRows=query('select jsonb_agg(c) from public.transaction_tax_classifications c;').data;
  const lifecycle=buildTaxDeductionsLifecycleProjection({rows:allRows.map(r=>mapDeductionTransactionRow({...r,taxScopeDisposition:'expense_cogs_in_matrix'})),businessId:B,taxYear:2026});
  const payload=workspace.buildPayload({overview:{},lifecycle,businessId:B,taxYear:2026,sourceFingerprint:'a'.repeat(64),generatedAt:new Date().toISOString()});
  db.check(db.sql(`update public.tax_workspace_projections set projection_data=${lit(payload)};`));
  const preview=await createGroupedDecisionPreview({supabase,businessId:B,taxYear:2026,groupId:identity.id,projectionId:'33333333-3333-4333-8333-333333333333',sourceFingerprint:'a'.repeat(64),actor});
  assert.equal(preview.actionableCount,4);assert.equal(preview.transactions.length,4);assert.equal(preview.matrixReconciliation.categoryKey,'unresolved');
  const previewId=preview.previewId;

  const changes={taxCategory:category,deductibilityStatus:category==='business_meals'?'partially_deductible':'fully_deductible',deductiblePercent:category==='business_meals'?50:100,taxTreatment:category==='business_meals'?'business_meals_business_purpose_confirmed':'category_business_purchase_confirmed'};
  const scope={taxCategory:'unclassified',qboAccountId:'unknown',decisionType:'category_confirmation',semanticFingerprint:identity.semanticFingerprint};
  const reason='Explicit test category confirmation';const fingerprint=buildGroupedDeductionDecisionFingerprint({businessId:B,taxYear:2026,...scope,transactionIds:ids,expectedPopulationTransactionIds:ids,personalExceptionIds:[],changes,reason});
  const input={scope,reason,scopeFingerprint:fingerprint,changes,targetTransactionIds:ids,expectedPopulationTransactionIds:ids,personalExceptionIds:[],previewId,idempotencyKey:'category-resolution-test-0001',confirmationFingerprint:'answer-supplies'};
  const before=query('select count(*) from public.tax_deduction_rules;').data;
  const answer={previewId,idempotencyKey:input.idempotencyKey,answer:'category_confirmation',taxCategory:category,businessPurposeConfirmed:true};
  const submit=(extra={})=>confirmGroupedDecisionPreview({supabase,businessId:B,taxYear:2026,actor,input:answer,...extra});
  await assert.rejects(submit({actor:{userId:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',source:'user',role:'user'}}),e=>e.code==='business_access_denied');
  await assert.rejects(submit({businessId:'22222222-2222-4222-8222-222222222222'}),e=>e.code==='business_access_denied');
  db.check(db.sql(`update public.transaction_tax_classifications set book_amount=book_amount-1 where transaction_id=${lit(ids[0])};`));
  await assert.rejects(submit(),e=>e.code==='scope_amount_changed');
  db.check(db.sql(`update public.transaction_tax_classifications set book_amount=${lit(rows.find(r=>r.transaction_id===ids[0]).book_amount)} where transaction_id=${lit(ids[0])};`));
  db.check(db.sql(`update public.tax_grouped_deduction_decision_previews set actionable_transaction_ids=${lit(ids.slice(0,3))} where id=${lit(previewId)};`));
  await assert.rejects(submit(),e=>e.code==='scope_membership_changed');
  db.check(db.sql(`update public.tax_grouped_deduction_decision_previews set actionable_transaction_ids=${lit(ids)} where id=${lit(previewId)};`));
  db.check(db.sql(`update public.transaction_tax_classifications set source='user',user_override=true where transaction_id=${lit(ids[0])};`));
  await assert.rejects(submit(),e=>e.code==='protected_authority_changed');
  db.check(db.sql(`update public.transaction_tax_classifications set user_override=false where transaction_id=${lit(ids[0])};update public.transaction_tax_classifications set source='rule_engine' where transaction_id=${lit(ids[0])};`));
  assert.equal(query('select count(*) from public.tax_classification_overrides;').data,0,'rejections never partially write');
  db.check(db.sql(`update public.tax_grouped_deduction_decision_previews set scope=jsonb_set(scope,'{workspace_source_fingerprint}','"stale"') where id=${lit(previewId)};`));
  await assert.rejects(submit(),e=>e.code==='stale_preview');
  db.check(db.sql(`update public.tax_grouped_deduction_decision_previews set scope=jsonb_set(scope,'{workspace_source_fingerprint}',to_jsonb(repeat('a',64))) where id=${lit(previewId)};`));
  const result=await submit();assert.equal(result.appliedCount,4);if(category==='business_meals') assert.equal(result.rule,null); else {assert.equal(result.rule.taxCategory,category);assert.equal(result.rule.categoryDefault,true);}assert.equal(query('select count(*) from public.tax_deduction_rules;').data,before+(category==='business_meals'?0:1),'Meals corrections never create an ordinary flat-rate default');
  const replay=await submit();assert.equal(replay.appliedCount,4);await assert.rejects(submit({input:{...answer,taxCategory:'bank_fees'}}),e=>e.code==='idempotency_payload_conflict');assert.equal(query('select count(*) from public.tax_classification_overrides;').data,4);
  if (category==='business_meals') {
    assert.equal(query("select to_jsonb(has_function_privilege('authenticated','public.apply_grouped_tax_category_decision(uuid,integer,uuid,text,text,text,jsonb,text,jsonb,jsonb,jsonb,jsonb)','execute'));").data,false);
    assert.equal(query("select to_jsonb(has_function_privilege('anon','public.apply_grouped_tax_category_decision(uuid,integer,uuid,text,text,text,jsonb,text,jsonb,jsonb,jsonb,jsonb)','execute'));").data,false);
  }
  const after=query(`select jsonb_agg(c) from public.transaction_tax_classifications c where source_qbo_account_id='unknown';`).data;
  assert.ok(after.every(r=>r.classification_status===(mode==='customer'?'user_confirmed':'bizzi_operator_confirmed')));
  assert.ok(after.every(r=>r.source===(mode==='customer'?'user':'bizzi_operator')));
  if(category==='business_meals') assert.ok(after.every(r=>Number(r.deductible_percent)===50 && r.tax_category==='business_meals'));
  assert.equal(query(`select count(*) from public.tax_classification_overrides where overridden_by=${lit(actor.userId)} and override_source=${lit(actor.source)};`).data,4);
  const published=await buildAndPersistTaxWorkspaceAfterDecision({supabase,businessId:B,taxYear:2026});
  assert.notEqual(published.projectionId,'33333333-3333-4333-8333-333333333333');
  assert.equal(published.payload.questionGroups.some(g=>g.id===identity.id),false);
  const committed=query(`select projection_data from public.tax_workspace_projections where id=${lit(published.projectionId)};`).data;
  assert.deepEqual(committed.identityEvidence.evaluated,payload.identityEvidence.evaluated);
  assert.equal(committed.matrix.find(r=>r.categoryKey===category).months['2026-06'].reviewedTransactionCount,4);

  const makeProjection=source=>{const lifecycle=buildTaxDeductionsLifecycleProjection({rows:source.map(r=>mapDeductionTransactionRow({...r,taxScopeDisposition:'expense_cogs_in_matrix'})),businessId:B,taxYear:2026});return workspace.buildPayload({overview:{},lifecycle,businessId:B,taxYear:2026,sourceFingerprint:'test',generatedAt:'2026-11-03'});};
  const pending=makeProjection(rows),resolved=makeProjection(after);assert.equal(pending.questionGroupCount,1);assert.equal(resolved.questionGroupCount,0);assert.equal(resolved.matrix[0].categoryKey,category);assert.equal(resolved.matrix[0].months['2026-06'].reviewedTransactionCount,4);workspace.validatePayload(resolved);
  // The same staff-authorized path must also complete the existing Meals and Gas question types.
  const mealsGroup=published.payload.questionGroups.find(g=>g.qboAccountName==='Meals');assert.ok(mealsGroup);
  const mealsPreview=await createGroupedDecisionPreview({supabase,businessId:B,taxYear:2026,groupId:mealsGroup.id,projectionId:published.projectionId,sourceFingerprint:published.payload.sourceFingerprint,actor});
  assert.equal(mealsPreview.actionableCount,2);
  await confirmGroupedDecisionPreview({supabase,businessId:B,taxYear:2026,actor,input:{previewId:mealsPreview.previewId,idempotencyKey:'meals-admin-test-command-0001',answer:'all_business'}});
  assert.ok(query("select jsonb_agg(c) from public.transaction_tax_classifications c where source_qbo_account_id='meals';").data.every(r=>r.deductible_percent===50&&r.classification_status===(mode==='customer'?'user_confirmed':'bizzi_operator_confirmed')));
  const afterMeals=await buildAndPersistTaxWorkspaceAfterDecision({supabase,businessId:B,taxYear:2026});
  assert.equal(afterMeals.payload.questionGroups.some(g=>g.decisionType==='vehicle_method'),false,'Gas retains the dedicated vehicle workflow');
  assert.equal(query("select count(*) from public.transaction_tax_classifications where source_qbo_account_id='gas' and user_override=true;").data,6);
  // Replaying migration/history recovery must not duplicate or replace the saved default.
  db.check(db.sql(defaultsMigration));
  assert.equal(query("select count(*) from public.tax_deduction_rules where version='tax-gl-category-default-v1';").data,category==='business_meals'?0:1);
  db.check(db.sql("delete from public.tax_deduction_rules where version='tax-gl-category-default-v1';"));
  db.check(db.sql(defaultsMigration));
  assert.equal(query("select count(*) from public.tax_deduction_rules where version='tax-gl-category-default-v1' and source_reference like 'gl_category_default:completed_operation:%';").data,category==='business_meals'?0:1,'recover a default from the genuine completed answer');
  db.check(db.sql(defaultsMigration));
  assert.equal(query("select count(*) from public.tax_deduction_rules where version='tax-gl-category-default-v1';").data,category==='business_meals'?0:1,'history recovery is idempotent');
  assert.notEqual(db.sql(`update public.transaction_tax_classifications set tax_category='unresolved' where transaction_id=${lit(ids[0])};`).status,0);
  assert.notEqual(db.sql(`select public.apply_grouped_tax_category_decision_from_preview(null,null,null,null,null,null,null,null,null,null,null,null,null,null);`,'authenticated').status,0);
 }finally{db.cleanup();}
});
