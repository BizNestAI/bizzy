/* global process */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
const container = process.env.TEST_POSTGRES_CONTAINER;
test('tax evidence batch is read-only, tenant scoped, bounded, and service-role only', { skip: !container }, () => {
  const db = `tax_evidence_${Date.now()}`;
  const exec = (args, input) => execFileSync('docker', ['exec', '-i', container, ...args], { input, encoding: 'utf8' });
  exec(['createdb', '-U', 'postgres', db]);
  const sql = input => exec(['psql', '-U', 'postgres', '-d', db, '-v', 'ON_ERROR_STOP=1'], input);
  try {
    sql(`do $$ begin
      if not exists(select 1 from pg_roles where rolname='anon') then create role anon; end if;
      if not exists(select 1 from pg_roles where rolname='authenticated') then create role authenticated; end if;
      if not exists(select 1 from pg_roles where rolname='service_role') then create role service_role; end if;
    end $$;
    create table transaction_categorizations(transaction_id uuid,business_id uuid,status text,qbo_txn_id text,qbo_txn_type text,post_error text,posted_at timestamptz,decided_at timestamptz,txn_name text,final_qbo_account_id text,final_qbo_account_name text,suggested_qbo_account_id text,suggested_qbo_account_name text,meta jsonb);
    create table qbo_posted_transactions(id uuid,business_id uuid,transaction_id uuid,qbo_env text,realm_id text,qbo_txn_type text,qbo_txn_id text,qbo_sync_token text,status text,posted_at timestamptz,error text,response jsonb,payload jsonb);
    insert into transaction_categorizations(transaction_id,business_id,status,meta) values
      ('00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000010','posted','{"taxonomy_type":"expense"}'),
      ('00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000020','other-tenant','{}');
    insert into qbo_posted_transactions(business_id,transaction_id,status,response,payload) values
      ('00000000-0000-0000-0000-000000000010','00000000-0000-0000-0000-000000000001','posted','{"Purchase":{"Line":[{"Amount":10}]},"secret":"never_expose"}','{"AccountRef":{"value":"bank"},"secret":"never_expose"}');
    grant select on transaction_categorizations,qbo_posted_transactions to service_role;`);
    sql(readFileSync('supabase/migrations/20261210204000_tax_posting_evidence_batch.sql', 'utf8'));
    assert.match(sql(`do $$ declare evidence jsonb; begin
      evidence:=read_tax_posting_evidence('00000000-0000-0000-0000-000000000010',array['00000000-0000-0000-0000-000000000001'::uuid]);
      if jsonb_array_length(evidence->'catRows')<>1 or jsonb_array_length(evidence->'qboRows')<>1 then raise exception 'tenant filtering changed'; end if;
      if evidence#>>'{catRows,0,taxonomy_type}'<>'expense' then raise exception 'projection changed'; end if;
      if evidence#>>'{qboRows,0,payload_account_ref,value}'<>'bank' or evidence#>>'{qboRows,0,response_purchase_lines,0,Amount}'<>'10' then raise exception 'source evidence changed'; end if;
      if evidence::text like '%never_expose%' then raise exception 'unrequested payload leaked'; end if;
      if has_function_privilege('authenticated','public.read_tax_posting_evidence(uuid,uuid[])','execute') or has_function_privilege('anon','public.read_tax_posting_evidence(uuid,uuid[])','execute') then raise exception 'customer permission leaked'; end if;
      if not has_function_privilege('service_role','public.read_tax_posting_evidence(uuid,uuid[])','execute') then raise exception 'service permission missing'; end if;
      begin perform read_tax_posting_evidence('00000000-0000-0000-0000-000000000010',array_fill('00000000-0000-0000-0000-000000000001'::uuid,array[501])); raise exception 'unbounded batch'; exception when sqlstate '22023' then null; end;
      if (select count(*) from transaction_categorizations)<>2 then raise exception 'unexpected write'; end if;
    end $$;`), /DO/);
  } finally { exec(['dropdb', '-U', 'postgres', db]); }
});
