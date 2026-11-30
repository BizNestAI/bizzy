/* global process */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {stalePendingResolutionDatabaseSchema} from '../helpers/stalePendingResolutionDatabaseSchema.js';
import {withCanonicalDatabase} from '../helpers/canonicalRecheckDatabase.js';
import {buildOptimisticallyExcludedRow,patchFeedCacheForExclusion} from '../../src/services/bookkeeping/bookkeepingFeedMirrorLocalState.js';
const container=`bizzi-pending-exclusion-${process.pid}`,network=`${container}-net`;
function docker(args,input){const r=spawnSync('docker',args,{input,encoding:'utf8',maxBuffer:32e6});assert.equal(r.status,0,r.stderr);return r.stdout.trim();}
const sql=text=>docker(['exec','-i',container,'psql','-h','127.0.0.1','-U','postgres','-d','postgres','-v','ON_ERROR_STOP=1','-Atq'],text);
const migration=fs.readFileSync('supabase/migrations/20261130000000_excluded_pending_feed_visibility.sql','utf8');

test('Open Bookkeeping Access: October pending exclusion from November with All dates persists and appears once',{timeout:90000},async()=>{
 try{
  docker(['network','create','--internal',network]);
  docker(['run','--pull=never','--name',container,'--network',network,'-e','POSTGRES_USER=supabase_admin','-e','POSTGRES_PASSWORD=local-only','-d','postgres:17']);
  for(let i=0;i<100;i++){if(spawnSync('docker',['exec',container,'pg_isready','-h','127.0.0.1','-U','supabase_admin']).status===0)break;await new Promise(r=>setTimeout(r,100));}
  docker(['exec','-i',container,'psql','-U','supabase_admin','-d','postgres','-v','ON_ERROR_STOP=1'],stalePendingResolutionDatabaseSchema({includeScopeCorrection:true}));
  sql("alter role postgres password 'local-only';");
  sql(fs.readFileSync('supabase/migrations/20261120233000_handled_exclusion_posting_safety.sql','utf8'));
  const business=randomUUID(),actor=randomUUID(),pending=randomUUID(),settled=randomUUID();
  docker(['exec','-i',container,'psql','-U','supabase_admin','-d','postgres','-v','ON_ERROR_STOP=1'],`insert into auth.users(id) values('${actor}');`);
  sql(`insert into public.business_profiles(id,business_name,industry,team_size,state,services_offered,bookkeeping_start_date) values('${business}','Synthetic', 'Synthetic',1,'NC','Synthetic','2026-01-01');
   insert into public.user_profiles(id,email) values('${actor}','synthetic@example.invalid');
   insert into public.internal_staff_users(user_id,role,active) values('${actor}','owner_admin',true);
   insert into public.plaid_items(business_id,plaid_item_id,plaid_access_token,plaid_env,status) values('${business}','item','synthetic','production','connected');
   insert into public.plaid_accounts(business_id,plaid_item_id,plaid_account_id,plaid_env,name) values('${business}','item','blue-cash','production','Blue Cash Everyday');
   insert into public.bank_transactions(id,business_id,plaid_item_id,plaid_account_id,plaid_transaction_id,plaid_env,date,name,amount,signed_amount,direction,pending) values
   ('${pending}','${business}','item','blue-cash','pending-identity','production','2026-10-26','Bayside authorization',-9.63,-9.63,'OUTFLOW',true),
   ('${settled}','${business}','item','blue-cash','settled-identity','production','2026-10-31','BAYSIDE FUNPARK FOODMIAMI',-9.63,-9.63,'OUTFLOW',false);
   insert into public.transaction_categorizations(business_id,transaction_id,status,posted_at,qbo_txn_id,meta) values('${business}','${settled}','posted',now(),'existing-receipt','{}');
   insert into public.qbo_posted_transactions(business_id,transaction_id,qbo_env,realm_id,qbo_txn_type,status,qbo_txn_id,response) values('${business}','${settled}','production','synthetic-realm','Purchase','posted','existing-receipt','{"Id":"existing-receipt"}');`);
  const settledBefore=sql(`select to_jsonb(c) from public.transaction_categorizations c where transaction_id='${settled}'`);
  const receiptBefore=sql(`select to_jsonb(q) from public.qbo_posted_transactions q where transaction_id='${settled}'`);
  await withCanonicalDatabase({container,network},async db=>{
   process.env.SUPABASE_URL=db.supabaseUrl;process.env.SUPABASE_SERVICE_ROLE_KEY=db.supabaseKey;
   const {createExcludeTransactionHandler}=await import('../../src/api/bookkeeping/routes/bookkeeping.exclusions.routes.js');
   const req={auth:{userId:actor},business:{id:business},headers:{},params:{transactionId:pending},query:{year:'2026',month:'11'},body:{account_id:'blue-cash',reason:'Verified same purchase as posted October 31 charge'},tenantContext:{mode:'admin_view',businessId:business,staffUserId:actor,adminViewSessionId:'verified-session',expiresAt:new Date(Date.now()+60000).toISOString(),capabilities:['admin_bookkeeping_write']}};
   const invoke=async request=>{const res={statusCode:200,status(n){this.statusCode=n;return this;},json(body){this.body=body;return this;}};await createExcludeTransactionHandler({db})(request,res);return res;};
   const response=await invoke(req);assert.equal(response.statusCode,200,JSON.stringify(response.body));assert.equal(response.body.excluded,true);
   const result=await db.from('transaction_categorizations').select('*').eq('transaction_id',pending).single();assert.equal(result.error,null);assert.equal(result.data.status,'excluded');
   const auditBefore=sql(`select to_jsonb(c) from public.transaction_categorizations c where transaction_id='${pending}'`);
   const books=fs.readFileSync('src/pages/accounting/BookkeepingCleanup.jsx','utf8');
   const filterSource=books.slice(books.indexOf('function resolveBookkeepingDateFilter('),books.indexOf('function DateRangeFilter('));
   const resolveDateFilter=new Function(`${filterSource}; return resolveBookkeepingDateFilter;`)();
   const allDates=resolveDateFilter('all');assert.equal(allDates.range,'all');
   assert.equal(allDates.rangeStart,null);assert.equal(allDates.rangeEnd,null);
   const args={p_business_id:business,p_status_filter:'excluded',p_account_id:'blue-cash',p_range_start:allDates.rangeStart,p_range_end:allDates.rangeEnd};
   const count=async overrides=>{const r=await db.rpc('count_bookkeeping_transactions_bounded',{...args,...overrides});assert.equal(r.error,null,JSON.stringify(r.error));return Number(r.data);};
   const list=async overrides=>{const r=await db.rpc('get_bookkeeping_transactions_bounded',{...args,p_limit:25,p_offset:0,...overrides});assert.equal(r.error,null,JSON.stringify(r.error));return r.data;};
   assert.equal(await count(),0,'Reproduces saved exclusion disappearing from SQL count');assert.equal((await list()).length,0);
   const properties=()=>sql("select jsonb_agg(to_jsonb(p)-'prosrc' order by p.proname) from pg_proc p where oid in ('public.get_bookkeeping_transactions_bounded(uuid,text,text,date,date,integer,integer)'::regprocedure,'public.count_bookkeeping_transactions_bounded(uuid,text,text,date,date)'::regprocedure)");
   const before=properties();
   assert.throws(()=>sql(migration.replace("notify pgrst,'reload schema';","select 1/0; notify pgrst,'reload schema';")),/division by zero/);assert.equal(await count(),0);
   sql(migration);sql(migration);assert.equal(properties(),before,'Owners, ACLs, signatures, settings and result contracts unchanged');
   assert.equal(await count(),1);const rows=await list();assert.equal(rows.length,1);assert.equal(rows[0].id,pending);assert.equal(Number(rows[0].total_count),1);
   assert.equal(await count({p_status_filter:'pending'}),0);assert.equal(await count({p_status_filter:'posted'}),1);
   assert.equal(await count({p_range_start:'2026-11-01',p_range_end:'2026-12-01'}),0,'Explicit November filter still applies');
   assert.equal(await count({p_business_id:randomUUID()}),0);assert.equal(await count({p_account_id:'other-card'}),0);
   assert.equal((await invoke({...req,body:{...req.body,business_id:randomUUID()}})).statusCode,403);
   const repeat=await invoke(req);assert.equal(repeat.statusCode,200);assert.equal(repeat.body.idempotent,true);assert.equal(await count(),1);
   assert.equal(sql(`select to_jsonb(c) from public.transaction_categorizations c where transaction_id='${pending}'`),auditBefore,'Visibility fix and replay preserve original audit record');
   const local=buildOptimisticallyExcludedRow({id:pending,pending:true,primary_feed:'pending'},response.body);
   const excluded=patchFeedCacheForExclusion({rows:[],totalCount:0},{transaction:local,sourceTab:'pending',targetTab:'excluded',page:1});
   assert.equal(excluded.rows.length,1);assert.equal(excluded.rows[0].id,pending);
   assert.equal((await list())[0].id,pending,'Reload returns saved identity exactly once');
   assert.equal(sql(`select to_jsonb(c) from public.transaction_categorizations c where transaction_id='${settled}'`),settledBefore);
   assert.equal(sql(`select to_jsonb(q) from public.qbo_posted_transactions q where transaction_id='${settled}'`),receiptBefore);
   assert.equal(sql(`select actor from public.bookkeeping_exclusion_events where transaction_id='${pending}' and event_type='exclusion_completed'`),actor);
  });
 }finally{spawnSync('docker',['rm','-f',container]);spawnSync('docker',['network','rm',network]);}
});
