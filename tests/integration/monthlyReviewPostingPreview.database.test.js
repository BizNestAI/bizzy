/* global process */
import test from 'node:test';
import {verifyDistinctChargeWorker} from '../helpers/distinctChargeWorkerCase.js';
import fs from 'node:fs';
import {monthlyReviewHandledButtons} from '../helpers/monthlyReviewHandledButtons.js';
import {reviewHandledDuplicate} from '../../src/services/bookkeeping/handledDuplicateReviewService.js';
import {buildCanonicalPostingPreview} from '../../src/services/bookkeeping/canonicalPostingCompiler.js';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {stalePendingResolutionDatabaseSchema} from '../helpers/stalePendingResolutionDatabaseSchema.js';
import {withCanonicalDatabase} from '../helpers/canonicalRecheckDatabase.js';
const container=`bizzi-preview-recovery-${process.pid}`,network=`${container}-net`,business=randomUUID();
function docker(args,input){const r=spawnSync('docker',args,{input,encoding:'utf8',maxBuffer:32e6});assert.equal(r.status,0,r.stderr);return r.stdout.trim();}
let ready=false;
function sql(text){return docker(['exec','-i',container,'psql','-U',ready?'postgres':'supabase_admin','-d','postgres','-v','ON_ERROR_STOP=1','-Atq'],text);}
function seedAuthUser(id){docker(['exec','-i',container,'psql','-U','supabase_admin','-d','postgres','-v','ON_ERROR_STOP=1'],`insert into auth.users(id) values('${id}');`);}
async function ok(query){const r=await query;assert.equal(r.error,null,JSON.stringify(r.error));return r.data;}
test('Actual Monthly Review Preview & post: overlapping settlements, new candidate, same-command resume, receipt and uncertain-write fences',{timeout:90000},async ()=>{
 try{
  docker(['network','create','--internal',network]);
  docker(['run','--pull=never','--name',container,'--network',network,'-e','POSTGRES_USER=supabase_admin','-e','POSTGRES_PASSWORD=local-only','-d','postgres:17']);
  for(let i=0;i<100;i++){if(spawnSync('docker',['exec',container,'pg_isready','-h','127.0.0.1','-U','supabase_admin']).status===0)break;await new Promise(r=>setTimeout(r,100));}
  const directory=`/private/tmp/${container}-catalog`;fs.mkdirSync(directory,{recursive:true});
  for(const file of ['catalog.json','supplement.json','scope-roots.json'])fs.copyFileSync(`tests/fixtures/stalePendingProduction/${file}`,`${directory}/${file}`);
  const roots=JSON.parse(fs.readFileSync(`${directory}/scope-roots.json`));roots.relations=[...new Set([...roots.relations,'vendor_rules','transaction_splits','bookkeeping_posting_eligibility_rechecks','bookkeeping_interactive_posting_commands'])];
  roots.functions.push('claim_bookkeeping_interactive_posting_command(text,text,timestamp with time zone,integer)');
  fs.writeFileSync(`${directory}/scope-roots.json`,JSON.stringify(roots));
  const build=spawnSync(process.execPath,['scripts/buildStalePendingCatalogFixture.js',directory],{encoding:'utf8'});assert.equal(build.status,0,build.stderr);
  const original=fs.readFileSync('tests/fixtures/stalePendingProduction/prerequisites.sql','utf8');
  const transitions=stalePendingResolutionDatabaseSchema({includeScopeCorrection:true}).slice(original.length);
  sql(fs.readFileSync(`${directory}/prerequisites.sql`,'utf8')+transitions);ready=true;
  for(const file of ['20261120233000_handled_exclusion_posting_safety.sql','20261123230000_canonical_posting_shape_authority.sql','20261124000000_restore_posting_execution_taxonomy_guard.sql','20261124020000_pre_provider_posting_failure_lifecycle.sql'])sql(fs.readFileSync(`supabase/migrations/${file}`,'utf8'));
  const migration=fs.readFileSync('supabase/migrations/20261125010000_reviewed_distinct_charge_schedule.sql','utf8');
  const previous=sql("select md5(pg_get_functiondef('public.auto_post_technical_block(public.transaction_categorizations,text,jsonb,date)'::regprocedure))");
  assert.throws(()=>sql(migration.replace("notify pgrst,'reload schema';","select 1/0;notify pgrst,'reload schema';")),/division by zero/);
  assert.equal(sql("select to_regprocedure('public.inspect_distinct_charge_schedule(uuid,uuid,text)') is null"),'t');
  sql(migration);
  const matchRecoveryMigration=fs.readFileSync('supabase/migrations/20261215010000_monthly_review_categorized_posting.sql','utf8');
  assert.throws(()=>sql(matchRecoveryMigration.replace("notify pgrst,'reload schema';","select 1/0;notify pgrst,'reload schema';")),/division by zero/);
  assert.equal(sql("select to_regprocedure('public.prepare_monthly_review_categorized_posting(uuid,uuid,text,uuid,boolean,text)') is null"),'t');
  sql(matchRecoveryMigration);sql(matchRecoveryMigration);
  assert.equal(sql("select has_function_privilege('service_role','public.prepare_monthly_review_categorized_posting(uuid,uuid,text,uuid,boolean,text)','execute') and not has_function_privilege('authenticated','public.prepare_monthly_review_categorized_posting(uuid,uuid,text,uuid,boolean,text)','execute')"),'t');
  assert.equal(sql("select md5(pg_get_functiondef('public.auto_post_technical_block(public.transaction_categorizations,text,jsonb,date)'::regprocedure))"),previous);
  for(const signature of ['public.inspect_distinct_charge_schedule(uuid,uuid,text)','public.schedule_reviewed_distinct_charge(uuid,uuid,uuid,text,uuid,numeric,text)']) {
   assert.equal(sql(`select has_function_privilege('service_role','${signature}','execute') and not has_function_privilege('anon','${signature}','execute') and not has_function_privilege('authenticated','${signature}','execute')`),'t');
   assert.equal(sql(`select pg_get_userbyid(proowner)||'|'||prosecdef||'|'||array_to_string(proconfig,',') from pg_proc where oid='${signature}'::regprocedure`),'postgres|true|search_path=pg_catalog, public');
  }
  sql("alter role postgres password 'local-only';");
  await withCanonicalDatabase({container,network},async db=>{
   process.env.SUPABASE_URL=db.supabaseUrl;process.env.SUPABASE_SERVICE_ROLE_KEY=db.supabaseKey;
   process.env.QB_ENVIRONMENT='production';process.env.NODE_ENV='test';
   const actor=randomUUID(),source=randomUUID(),other=randomUUID();seedAuthUser(actor);
   sql(`insert into public.business_profiles(id,business_name,industry,team_size,state,services_offered,auto_post_to_quickbooks,bookkeeping_start_date) values('${business}','Synthetic','Synthetic',1,'NC','Synthetic',true,'2026-01-01');
    insert into public.user_profiles(id,email) values('${actor}','museum@example.invalid');
    insert into public.internal_staff_users(user_id,role,active) values('${actor}','owner_admin',true);
    insert into public.plaid_items(business_id,plaid_item_id,plaid_env,plaid_access_token,status) values('${business}','card','production','synthetic','connected');
    insert into public.plaid_accounts(business_id,plaid_item_id,plaid_account_id,plaid_env,name) values('${business}','card','card','production','CREDIT CARD');
    insert into public.quickbooks_tokens(business_id,access_token,refresh_token,realm_id,qbo_env) values('${business}','synthetic','synthetic','museum-realm','production');
    insert into public.qbo_accounts_cache(business_id,realm_id,qbo_env,qbo_account_id,name,account_type) values
    ('${business}','museum-realm','production','source-card','CREDIT CARD','Credit Card'),('${business}','museum-realm','production','entertainment','Entertainment','Expense');
    insert into public.plaid_qbo_account_mappings(business_id,plaid_account_id,qbo_account_id,qbo_account_name,qbo_account_type) values('${business}','card','source-card','CREDIT CARD','CreditCard');
    insert into public.bank_transactions(id,business_id,plaid_item_id,plaid_account_id,plaid_transaction_id,plaid_env,date,amount,direction,pending,name,merchant_name) values
    ('${source}','${business}','card','card','source-one','production','2026-11-09',-28,'OUTFLOW',false,'WITCH DUNGEON MUSEUM','Witch Dungeon Museum'),
    ('${other}','${business}','card','card','source-two','production','2026-11-09',-28,'OUTFLOW',false,'WITCH DUNGEON MUSEUM','Witch Dungeon Museum');`);
   const candidate={qbo_txn_id:'2209',qbo_txn_type:'CreditCardCharge',txn_date:'2026-11-09',amount:28,account_matches:true,date_matches:true,amount_matches:true,source_qbo_account_id:'source-card',destination_qbo_account_id:'entertainment'};
   const meta={safe_to_auto_post:true,posting_in_progress:false,qbo_duplicate_detection_confidence:'AMBIGUOUS',possible_qbo_duplicate:true,qbo_duplicate_candidates:[candidate],post_idempotency_key:'original-key',posting_execution_request_id:'original-request'};
   const sourceSummary={amount:-28,date:'2026-11-09',plaid_transaction_id:'source-one',final_qbo_account_id:'entertainment',mapped_qbo_account_id:'source-card'};
   await ok(db.from('qbo_posted_transactions').insert([
    {business_id:business,transaction_id:source,qbo_env:'production',realm_id:'museum-realm',status:'pending',attempt_count:1,qbo_txn_type:'CreditCardCharge',request_id:'original-request',idempotency_key:'original-key',error:'possible_qbo_duplicate',payload_summary:sourceSummary,last_error:{message:'possible_qbo_duplicate'},response_summary:{duplicate_detection_confidence:'AMBIGUOUS',candidates:[candidate]}}
   ]));
   await ok(db.from('transaction_categorizations').insert([
    {business_id:business,transaction_id:other,status:'approved',final_qbo_account_id:'entertainment',post_after:new Date(Date.now()+3600000).toISOString(),meta:{safe_to_auto_post:true}},
    {business_id:business,transaction_id:source,status:'failed',post_error:'possible_qbo_duplicate',final_qbo_account_id:'entertainment',final_qbo_account_name:'Entertainment',meta}
   ]));
   const firstCat=await ok(db.from('transaction_categorizations').select('*').eq('transaction_id',other).single());
   await verifyDistinctChargeWorker({db,businessId:business,transactionId:other,postAfter:firstCat.post_after,first:true});
   const firstReceipt=await ok(db.from('qbo_posted_transactions').select('*').eq('transaction_id',other).single());
   assert.equal(firstReceipt.qbo_txn_id,'2209');

   const buttonFor = (id, accountId, candidates) => monthlyReviewHandledButtons({businessId:business,row:{id,date:'2026-11-09',qbo_duplicate_candidates:candidates},accountId,
     request:async(path,options)=>{
       if(path.endsWith('/post-qbo-preview')) return {preview:await buildCanonicalPostingPreview({db,businessId:business,transactionId:id})};
       assert.ok(path.endsWith('/approve'));assert.equal(options.body.duplicate_override,true);
       return reviewHandledDuplicate({db,businessId:business,transactionId:id,actorId:actor,accountId,candidates:options.body.reviewed_candidates,confirmed:options.body.duplicate_risk_acknowledged});
     }});
   const witchButtons=buttonFor(source,'entertainment',[candidate]);
   await witchButtons.confirm();assert.equal(witchButtons.state.error,'');assert.match(witchButtons.state.errors[source],/Separate charge confirmed/);
   const witch=await ok(db.from('transaction_categorizations').select('*').eq('transaction_id',source).single());
   assert.equal(witch.status,'failed');assert.equal(witch.review_status,'handled');assert.ok(witch.post_after);assert.equal(witch.final_qbo_account_id,'entertainment');
   await witchButtons.confirm();assert.match(witchButtons.state.errors[source],/already saved/);
   await witchButtons.preview();assert.ok(witchButtons.state.modal?.transaction.posting_preview.preview_token,JSON.stringify(witchButtons.state));
   await verifyDistinctChargeWorker({db,businessId:business,transactionId:source,postAfter:witch.post_after,existingReceipt:firstReceipt.response,interactive:true,actorId:actor});
   assert.equal((await ok(db.from('qbo_posted_transactions').select('id').eq('business_id',business).eq('status','posted'))).length,2);

   // MicroMart: an already-posted Nov 25 source and a Nov 24 source whose
   // review was saved before discovery returned different candidates.
   const microOther=randomUUID(),micro=randomUUID();
   await ok(db.from('qbo_accounts_cache').insert({business_id:business,realm_id:'museum-realm',qbo_env:'production',qbo_account_id:'meals',name:'Meals',account_type:'Expense'}));
   await ok(db.from('bank_transactions').insert([microOther,micro].map(id=>({id,business_id:business,plaid_item_id:'card',plaid_account_id:'card',plaid_transaction_id:id,plaid_env:'production',date:'2026-11-25',amount:-5.4,direction:'OUTFLOW',pending:false,name:'MICRO MART 650000013ATLANTA',merchant_name:'Micromart'}))));
   await ok(db.from('transaction_categorizations').insert([microOther,micro].map(id=>({business_id:business,transaction_id:id,status:'approved',final_qbo_account_id:'meals',final_qbo_account_name:'Meals',post_after:new Date(Date.now()+3600000).toISOString(),meta:{safe_to_auto_post:true}}))));
   await verifyDistinctChargeWorker({db,businessId:business,transactionId:microOther,postAfter:new Date(Date.now()+3600000).toISOString(),first:true,amount:5.4,targetAccount:'meals',targetName:'Meals',receiptId:'2236'});
   const microReceipt=await ok(db.from('qbo_posted_transactions').select('*').eq('transaction_id',microOther).single());
   const newCandidate={qbo_txn_id:'2236',qbo_txn_type:'CreditCardCharge',txn_date:'2026-11-25',amount:5.4,source_qbo_account_id:'source-card',destination_qbo_account_id:'meals'};
   await ok(db.from('transaction_categorizations').update({post_after:null,meta:{safe_to_auto_post:true,possible_qbo_duplicate:true,qbo_duplicate_candidates:[newCandidate],duplicate_override_decision:{decision_version:3,reviewed_candidates:[{...newCandidate,qbo_txn_id:'2216'}]}}}).eq('transaction_id',micro));
   const microButtons=buttonFor(micro,'meals',[newCandidate]);
   await assert.rejects(()=>reviewHandledDuplicate({db,businessId:business,transactionId:micro,actorId:randomUUID(),accountId:'meals',candidates:[newCandidate],confirmed:true}));
   await assert.rejects(()=>reviewHandledDuplicate({db,businessId:randomUUID(),transactionId:micro,actorId:actor,accountId:'meals',candidates:[newCandidate],confirmed:true}));
   const beforeReview=await ok(db.from('transaction_categorizations').select('*').eq('transaction_id',micro).single());
   const reviewArgs={db,businessId:business,transactionId:micro,actorId:actor,accountId:'meals',candidates:[newCandidate],confirmed:true};
   await assert.rejects(()=>reviewHandledDuplicate({...reviewArgs,candidates:[{...newCandidate,amount:9}]}),/candidate_changed/);
   await ok(db.from('transaction_categorizations').update({meta:{...beforeReview.meta,ambiguous_provider_outcome:true}}).eq('transaction_id',micro));
   await assert.rejects(()=>reviewHandledDuplicate(reviewArgs),/provider_write_ambiguity/);
   await ok(db.from('transaction_categorizations').update({meta:beforeReview.meta}).eq('transaction_id',micro));
   await ok(db.from('bookkeeping_posting_jobs').update({lease_owner:'other-worker',lease_expires_at:new Date(Date.now()+60000).toISOString()}).eq('transaction_id',micro));
   await assert.rejects(()=>reviewHandledDuplicate(reviewArgs),/provider_write_ambiguity/);
   await ok(db.from('bookkeeping_posting_jobs').update({lease_owner:null,lease_expires_at:null}).eq('transaction_id',micro));
   await microButtons.confirm();assert.match(microButtons.state.errors[micro],/review saved/);
   const reviewedMicro=await ok(db.from('transaction_categorizations').select('*').eq('transaction_id',micro).single());
   assert.equal(reviewedMicro.status,'approved');assert.equal(reviewedMicro.post_after,null);assert.equal(reviewedMicro.meta.duplicate_review_history.length,1);
   await microButtons.confirm();assert.match(microButtons.state.errors[micro],/already saved/);
   await microButtons.preview();assert.ok(microButtons.state.modal?.transaction.posting_preview.preview_token,JSON.stringify(microButtons.state));
   const extraSource=randomUUID();
   await ok(db.from('bank_transactions').insert({id:extraSource,business_id:business,plaid_item_id:'card',plaid_account_id:'card',plaid_transaction_id:extraSource,plaid_env:'production',date:'2026-11-25',amount:-5.4,direction:'OUTFLOW',pending:false,name:'MICRO MART 650000013ATLANTA',merchant_name:'Micromart'}));
   await ok(db.from('transaction_categorizations').insert({business_id:business,transaction_id:extraSource,status:'approved',final_qbo_account_id:'meals',final_qbo_account_name:'Meals',post_after:new Date(Date.now()+3600000).toISOString(),meta:{safe_to_auto_post:true}}));
   await verifyDistinctChargeWorker({db,businessId:business,transactionId:extraSource,postAfter:new Date(Date.now()+3600000).toISOString(),first:true,amount:5.4,targetAccount:'meals',targetName:'Meals',receiptId:'2231'});
   const extraReceipt=await ok(db.from('qbo_posted_transactions').select('*').eq('transaction_id',extraSource).single());
   const {buildMonthlyReviewPostingPreview,submitMonthlyReviewPosting}=await import('../../src/services/bookkeeping/monthlyReviewPostingPreviewService.js');
   const beforeSubmit=await buildMonthlyReviewPostingPreview({db,businessId:business,transactionId:micro});
   assert.equal(beforeSubmit.requires_separate_charge_confirmation,false);
   await ok(db.from('transaction_categorizations').update({meta:{...reviewedMicro.meta,ambiguous_provider_outcome:true}}).eq('transaction_id',micro));
   const uncertain=await buildMonthlyReviewPostingPreview({db,businessId:business,transactionId:micro});assert.equal(uncertain.recovery.action,'reconcile_receipt');
   let forbiddenCalls=0;
   const blocked=await submitMonthlyReviewPosting({db,businessId:business,transactionId:micro,actorId:actor,body:{confirmed_execution:true,preview_token:uncertain.preview_token,approved_final_account_id:'meals'},executeCommand:async()=>{forbiddenCalls++;}});
   assert.equal(blocked.outcome,'blocked');assert.equal(forbiddenCalls,0);
   const reconcileBlocked=await submitMonthlyReviewPosting({db,businessId:business,transactionId:micro,actorId:actor,body:{reconcile_receipt:true},executeCommand:async()=>{forbiddenCalls++;}});
   assert.equal(reconcileBlocked.outcome,'reconciliation_required');assert.match(reconcileBlocked.message,/No authoritative receipt/);assert.equal(forbiddenCalls,0);
   await ok(db.from('transaction_categorizations').update({meta:reviewedMicro.meta}).eq('transaction_id',micro));
   const ownerReplacement=randomUUID();
   await ok(db.from('bank_transactions').insert({id:ownerReplacement,business_id:business,plaid_item_id:'card',plaid_account_id:'card',plaid_transaction_id:ownerReplacement,plaid_env:'production',date:'2026-11-25',amount:-5.4,direction:'OUTFLOW',pending:false,name:'MICRO MART 650000013ATLANTA',merchant_name:'Micromart'}));
   const ownerPreview=await buildMonthlyReviewPostingPreview({db,businessId:business,transactionId:micro});
   await ok(db.from('qbo_posted_transactions').update({transaction_id:ownerReplacement}).eq('id',microReceipt.id));
   const changedOwner=await submitMonthlyReviewPosting({db,businessId:business,transactionId:micro,actorId:actor,body:{confirmed_execution:true,preview_token:ownerPreview.preview_token,approved_final_account_id:'meals',reviewed_candidates:ownerPreview.candidates},executeCommand:async()=>{forbiddenCalls++;}});
   assert.equal(changedOwner.outcome,'preview_changed');assert.equal(changedOwner.preview.evidence_changes.changed[0].after.conflict_transaction_id,ownerReplacement);assert.equal(forbiddenCalls,0);
   await ok(db.from('qbo_posted_transactions').update({transaction_id:microOther}).eq('id',microReceipt.id));
   let firstOperation;
   await verifyDistinctChargeWorker({db,businessId:business,transactionId:micro,postAfter:new Date(Date.now()+3600000).toISOString(),existingReceipt:microReceipt.response,discoveredReceipts:[extraReceipt.response],interactive:true,actorId:actor,amount:5.4,targetAccount:'meals',targetName:'Meals',receiptId:'micro-second',expectedWrites:3,
    previewWorkflow:async({ui,writes})=>{
      assert.match(ui.text(),/2236/);
      await ui.doubleClick('Post now');
      assert.equal(writes.length,2,'The unreviewed newly surfaced candidate prevents a write');
      assert.match(ui.text(),/Added candidates: 2231/);assert.match(ui.text(),/2231/);
      const failed=await ok(db.from('bookkeeping_interactive_posting_commands').select('*').eq('business_id',business).contains('transaction_ids',[micro]).single());firstOperation=failed.operation_id;
      assert.equal(failed.failure_code,'duplicate_candidate_changed_review_again');
      await ui.confirmSeparate();await ui.doubleClick('Post as a separate charge');
      assert.match(ui.text(),/Posted to QuickBooks/);
      const resumed=await ok(db.from('bookkeeping_interactive_posting_commands').select('*').eq('operation_id',firstOperation).single());
      assert.equal(resumed.state,'posted');assert.equal(resumed.merchant_snapshot.duplicate_override_decision.reviewed_candidates.length,2);
    }});
   assert.equal((await ok(db.from('bookkeeping_interactive_posting_commands').select('operation_id').eq('business_id',business).contains('transaction_ids',[micro]))).length,1);
   const receiptPreview=await buildMonthlyReviewPostingPreview({db,businessId:business,transactionId:micro});assert.equal(receiptPreview.recovery.action,'finalize_receipt');
   const receiptBlocked=await submitMonthlyReviewPosting({db,businessId:business,transactionId:micro,actorId:actor,body:{confirmed_execution:true,preview_token:receiptPreview.preview_token,approved_final_account_id:'meals'},executeCommand:async()=>{forbiddenCalls++;}});
   assert.equal(receiptBlocked.outcome,'blocked');assert.equal(forbiddenCalls,0);
   for(let replay=0;replay<2;replay++){
    const finalized=await submitMonthlyReviewPosting({db,businessId:business,transactionId:micro,actorId:actor,body:{reconcile_receipt:true},executeCommand:async()=>{forbiddenCalls++;},finalizeReceipt:async args=>{assert.equal(args.transactionId,micro);assert.ok(args.qboTxnId);}});
    assert.equal(finalized.outcome,'posted');assert.equal(forbiddenCalls,0);
   }
   assert.equal((await ok(db.from('bookkeeping_posting_jobs').select('id').eq('business_id',business).eq('transaction_id',micro))).length,1);
   // Categorized fees recover in the actual preview -> admin confirmation ->
   // worker flow, keeping the selected GL account and exactly one receipt.
   await ok(db.from('qbo_accounts_cache').update({account_type:'Bank'}).eq('business_id',business).eq('qbo_account_id','source-card'));
   await ok(db.from('plaid_qbo_account_mappings').update({qbo_account_type:'Bank'}).eq('business_id',business).eq('plaid_account_id','card'));
   for (const failed of [false,true]) {
    const fee=randomUUID();
    await ok(db.from('bank_transactions').insert({id:fee,business_id:business,plaid_item_id:'card',plaid_account_id:'card',plaid_transaction_id:fee,plaid_env:'production',date:'2026-12-04',amount:-8.4,direction:'OUTFLOW',pending:false,name:'TRAN FEE INTUIT 06078643'}));
    await ok(db.from('transaction_categorizations').insert({business_id:business,transaction_id:fee,status:failed?'failed':'approved',final_qbo_account_id:'entertainment',final_qbo_account_name:'Entertainment',post_error:failed?'retained_posting_blocker':'match_check_unavailable',meta:{post_block_reason:'match_check_unavailable',auto_post_block_reason:'match_check_unavailable',posting_in_progress:false}}));
    const recoveryArgs={p_business_id:business,p_transaction_id:fee,p_account_id:'entertainment',p_actor_id:actor,p_apply:false,p_env:'production'};
    if(failed){
     await ok(db.from('qbo_posted_transactions').insert({business_id:business,transaction_id:fee,qbo_env:'production',realm_id:'museum-realm',status:'processing',processing_started_at:'2026-12-01T00:00:00Z',lease_expires_at:'2026-12-01T00:01:00Z',request_id:`fee-${fee}`,idempotency_key:`fee-${fee}`,qbo_txn_type:'Purchase'}));
     assert.equal((await ok(db.rpc('prepare_monthly_review_categorized_posting',recoveryArgs))).recoverable,false,'An expired intent alone does not prove a failed pre-provider guard');
     await ok(db.from('bookkeeping_post_attempts').insert({business_id:business,transaction_id:fee,status:'failed',attempted_at:'2026-12-01T00:02:00Z',error_message:'retained_posting_blocker'}));
     await ok(db.from('bookkeeping_interactive_posting_commands').insert({operation_id:`fee-${fee}`,business_id:business,actor_id:actor,idempotency_key:`fee-${fee}`,transaction_ids:[fee],selected_qbo_account_id:'entertainment',remember_for_future:false,state:'failed',stage:'failed',failure_code:'retained_posting_blocker',child_operations:{[fee]:`fee-${fee}`},event_timeline:[]}));
    }
    assert.equal((await ok(db.rpc('prepare_monthly_review_categorized_posting',recoveryArgs))).recoverable,true);
    assert.equal((await ok(db.rpc('prepare_monthly_review_categorized_posting',{...recoveryArgs,p_account_id:'meals'}))).recoverable,false);
    const before=await ok(db.from('transaction_categorizations').select('*').eq('transaction_id',fee).single());
    for(const protection of [{ambiguous_provider_outcome:true},{posting_reconcile_before_retry:true},{provider_write_started_at:new Date().toISOString()},{qbo_duplicate_candidates:[{deterministic:true}]}]){
     await ok(db.from('transaction_categorizations').update({meta:{...before.meta,...protection}}).eq('transaction_id',fee));
     assert.equal((await ok(db.rpc('prepare_monthly_review_categorized_posting',recoveryArgs))).recoverable,false);
    }
    await ok(db.from('transaction_categorizations').update({meta:before.meta}).eq('transaction_id',fee));
    await assert.rejects(()=>ok(db.rpc('prepare_monthly_review_categorized_posting',{...recoveryArgs,p_apply:true,p_actor_id:randomUUID()})));
    await verifyDistinctChargeWorker({db,businessId:business,transactionId:fee,postAfter:new Date().toISOString(),interactive:true,bank:true,actorId:actor,amount:8.4,receiptId:`posted-${fee}`,expectedWrites:1,
     previewWorkflow:async({ui,latest})=>{
      assert.equal(latest.recovery.action,'retry');assert.equal(latest.recovery.clear_superseded_match,true);
      assert.doesNotMatch(ui.text(),/An earlier write is uncertain/);
      await ui.doubleClick('Post now');
      assert.match(ui.text(),/Posted to QuickBooks/,JSON.stringify({cat:await ok(db.from('transaction_categorizations').select('*').eq('transaction_id',fee).single()),intent:await ok(db.from('qbo_posted_transactions').select('*').eq('transaction_id',fee).maybeSingle())}));
     }});
    const posted=await ok(db.from('transaction_categorizations').select('*').eq('transaction_id',fee).single());
    assert.equal(posted.final_qbo_account_id,'entertainment');assert.equal(posted.meta.monthly_review_match_recovery.actor_id,actor);
    assert.equal((await ok(db.rpc('prepare_monthly_review_categorized_posting',recoveryArgs))).recoverable,false);
   }
   await microButtons.confirm();assert.match(microButtons.state.errors[micro],/confirmed_or_posted_transaction_protected/);
   await microButtons.preview();assert.match(microButtons.state.errors[micro],/already posted/);
  });
 }finally{spawnSync('docker',['rm','-f',container]);spawnSync('docker',['network','rm',network]);}
});
