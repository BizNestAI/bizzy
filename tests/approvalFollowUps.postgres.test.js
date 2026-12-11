import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
const container=process.env.TEST_POSTGRES_CONTAINER;
test('approval and outbox commit together, replay once, recover crashes, and deny API roles', {skip:!container},()=>{
 const database=`approval_followups_${Date.now()}`;
 const exec=(args,input)=>execFileSync('docker',['exec','-i',container,...args],{input,encoding:'utf8'});
 exec(['createdb','-U','postgres',database]);
 try {
 const sql=input=>exec(['psql','-U','postgres','-d',database,'-v','ON_ERROR_STOP=1'],input);
 sql(`create table transaction_categorizations(business_id uuid,transaction_id uuid,status text,final_qbo_account_id text,final_qbo_account_name text,meta jsonb,primary key(business_id,transaction_id));
 create table vendor_rule_learning_jobs(id uuid default gen_random_uuid() primary key,business_id uuid,transaction_id uuid,actor_id uuid,status text,attempt_count integer,last_error text,process_after timestamptz,updated_at timestamptz,created_at timestamptz default now(),claimed_by text,claimed_at timestamptz,completed_at timestamptz,unique(business_id,transaction_id));
 do $$begin if not exists(select 1 from pg_roles where rolname='anon') then create role anon; end if; if not exists(select 1 from pg_roles where rolname='authenticated') then create role authenticated; end if; if not exists(select 1 from pg_roles where rolname='service_role') then create role service_role; end if;end$$;`);
 const migration=readFileSync('supabase/migrations/20261211100000_atomic_approval_follow_ups.sql','utf8');sql(migration);sql(migration);
 const b='11111111-1111-4111-8111-111111111111',t='22222222-2222-4222-8222-222222222222';
 sql(`insert into transaction_categorizations values('${b}','${t}','approved','42','Supplies','{"approval_idempotency_key":"key","approval_follow_up":{"version":1,"approval_key":"key","actor_type":"user","only_this_transaction":true}}');
 do $$begin if (select count(*) from vendor_rule_learning_jobs)<>1 then raise exception 'missing outbox';end if;end$$;
 update vendor_rule_learning_jobs set status='completed';
 update transaction_categorizations set meta=meta||'{"other":"update"}';
 do $$begin if (select status from vendor_rule_learning_jobs)<>'completed' then raise exception 'replayed job';end if;end$$;
 update transaction_categorizations set meta='{"approval_idempotency_key":"key2","approval_follow_up":{"version":1,"approval_key":"key2","only_this_transaction":true}}';
 do $$begin if (select approval_context->>'approval_key' from vendor_rule_learning_jobs)<>'key2' then raise exception 'new decision not queued';end if;end$$;
 update vendor_rule_learning_jobs set status='processing',attempt_count=1,claimed_at=now()-interval '20 minutes',claimed_by='crashed';
 select * from claim_vendor_rule_learning_jobs('replacement',25,'${b}',now());
 do $$begin if (select claimed_by from vendor_rule_learning_jobs)<>'replacement' then raise exception 'not reclaimed';end if;end$$;
 alter table vendor_rule_learning_jobs add constraint synthetic_enqueue_failure check(approval_context->>'approval_key'<>'fail');
 do $$begin
   begin update transaction_categorizations set meta='{"approval_idempotency_key":"fail","approval_follow_up":{"version":1,"approval_key":"fail"}}';raise exception 'expected rejection';
   exception when check_violation then null;end;
   if (select meta->>'approval_idempotency_key' from transaction_categorizations)<>'key2' then raise exception 'decision not rolled back';end if;
   if has_function_privilege('anon','claim_vendor_rule_learning_jobs(text,integer,uuid,timestamptz)','execute') or has_function_privilege('authenticated','claim_vendor_rule_learning_jobs(text,integer,uuid,timestamptz)','execute') then raise exception 'API role privilege';end if;
   if not has_function_privilege('service_role','claim_vendor_rule_learning_jobs(text,integer,uuid,timestamptz)','execute') then raise exception 'missing worker privilege';end if;
 end$$;`);
 assert.ok(true);
 }finally{exec(['dropdb','-U','postgres',database]);}
});
