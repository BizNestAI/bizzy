begin;
-- Expose indexed scope keys directly so Postgres can push tenant/date/ID filters
-- into each UNION branch before expanding the historical JSON row.
do $migration$
declare bank_columns text; history_columns text;
begin
 select string_agg(case when attname='raw' then
   'coalesce(b.raw,''{}''::jsonb)-''tax_history''-''tax_source_kind'' as raw'
   else format('b.%I',attname) end,',' order by attnum),
 string_agg(case when attname in ('id','business_id','date') then format('h.%I',attname)
   when attname='is_archived' then '(h.status<>''posted'') as is_archived'
   else format('ctx.%I',attname) end,',' order by attnum)
 into bank_columns,history_columns from pg_attribute
 where attrelid='public.bank_transactions'::regclass and attnum>0 and not attisdropped;
 execute format($view$
create or replace view public.tax_transaction_bank_context with(security_invoker=true) as
 select %s from public.bank_transactions b
 where (not exists(select 1 from public.qbo_posted_transactions q where q.business_id=b.business_id and q.transaction_id=b.id and q.status='posted')
 or exists(select 1 from public.qbo_posted_transactions q join public.quickbooks_tokens t
  on t.business_id=q.business_id and t.realm_id=q.realm_id and t.qbo_env=q.qbo_env and t.is_active and t.status='active'
  where q.business_id=b.business_id and q.transaction_id=b.id and q.status='posted'))
 and not exists(
  select 1 from public.tax_qbo_history h join public.quickbooks_tokens t
   on t.business_id=h.business_id and t.realm_id=h.realm_id and t.qbo_env=h.qbo_env and t.is_active and t.status='active'
  join public.qbo_posted_transactions q on q.business_id=h.business_id and q.realm_id=h.realm_id and q.qbo_env=h.qbo_env
   and q.qbo_txn_type=h.qbo_txn_type and q.qbo_txn_id=h.qbo_txn_id and q.status='posted'
  where (h.canonical_bank_transaction_id is null or not exists(
   select 1 from public.tax_qbo_history active where active.business_id=h.business_id and active.realm_id=h.realm_id
    and active.qbo_env=h.qbo_env and active.qbo_txn_type=h.qbo_txn_type and active.qbo_txn_id=h.qbo_txn_id and active.status='posted'
  )) and q.transaction_id=b.id and b.business_id=h.business_id
 )
 union all
 select %s
 from public.tax_qbo_history h join public.quickbooks_tokens t
  on t.business_id=h.business_id and t.realm_id=h.realm_id and t.qbo_env=h.qbo_env and t.is_active and t.status='active'
 cross join lateral jsonb_populate_record(null::public.bank_transactions,h.bank_context) ctx
 where h.canonical_bank_transaction_id is null or not exists(
  select 1 from public.bank_transactions b where b.id=h.canonical_bank_transaction_id and b.business_id=h.business_id and not b.pending and not b.is_archived
 );
$view$,bank_columns,history_columns);
end $migration$;
-- Keep the existing service-only view permissions and source identity rules.
alter table public.tax_history_import_requests
 add column stage text not null default 'transactions',
 add column failure_stage text;
commit;
