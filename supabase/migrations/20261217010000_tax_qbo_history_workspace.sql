begin;
-- QuickBooks accounting lines are Tax sources, not new bank-feed transactions.
create table public.tax_qbo_history (
 id uuid primary key,
 business_id uuid not null references public.business_profiles(id) on delete cascade,
 realm_id text not null, qbo_env text not null check(qbo_env in ('production','sandbox')),
 qbo_txn_type text not null, qbo_txn_id text not null, qbo_line_id text not null,
 date date not null, bank_context jsonb not null,
 canonical_bank_transaction_id uuid references public.bank_transactions(id) on delete set null,
 status text not null check(status in ('posted','inactive')),
 source_updated_at timestamptz not null, updated_at timestamptz not null default now(),
 unique(business_id,id),
 unique(business_id,qbo_env,realm_id,qbo_txn_type,qbo_txn_id,qbo_line_id)
);
create index tax_qbo_history_scope_date on public.tax_qbo_history(business_id,qbo_env,realm_id,date);
alter table public.tax_qbo_history enable row level security;
revoke all on public.tax_qbo_history from public,anon,authenticated;
grant all on public.tax_qbo_history to service_role;

-- A shared FK target retains the original bank UUIDs and permits real QBO line
-- UUIDs throughout classification, review history, adjustments and run membership.
create table public.tax_source_identities (
 id uuid primary key,business_id uuid not null references public.business_profiles(id) on delete cascade,
 source_kind text not null check(source_kind in ('bank','quickbooks_history')),
 bank_transaction_id uuid references public.bank_transactions(id) on delete cascade,
 history_id uuid references public.tax_qbo_history(id) on delete cascade,
 unique(business_id,id),
 check((source_kind='bank' and bank_transaction_id is not null and bank_transaction_id=id and history_id is null)
    or (source_kind='quickbooks_history' and history_id is not null and history_id=id and bank_transaction_id is null))
);
alter table public.tax_source_identities enable row level security;
revoke all on public.tax_source_identities from public,anon,authenticated;
grant all on public.tax_source_identities to service_role;
insert into public.tax_source_identities(id,business_id,source_kind,bank_transaction_id)
 select id,business_id,'bank',id from public.bank_transactions where business_id is not null;
create function public.register_tax_source_identity() returns trigger
language plpgsql security definer set search_path=public as $$
begin
 if new.business_id is null then return new; end if;
 insert into public.tax_source_identities(id,business_id,source_kind,bank_transaction_id,history_id)
 values(new.id,new.business_id,case when tg_table_name='bank_transactions' then 'bank' else 'quickbooks_history' end,
  case when tg_table_name='bank_transactions' then new.id end,
  case when tg_table_name='tax_qbo_history' then new.id end)
 on conflict(id) do nothing;
 if not exists(select 1 from public.tax_source_identities where id=new.id and business_id=new.business_id
   and source_kind=case when tg_table_name='bank_transactions' then 'bank' else 'quickbooks_history' end) then
   raise exception 'tax_source_identity_conflict';
 end if;
 return new;
end $$;
revoke all on function public.register_tax_source_identity() from public,anon,authenticated;
create trigger bank_tax_source_identity after insert or update of business_id on public.bank_transactions
 for each row execute function public.register_tax_source_identity();
create trigger history_tax_source_identity after insert or update of business_id on public.tax_qbo_history
 for each row execute function public.register_tax_source_identity();

alter table public.transaction_tax_classifications drop constraint transaction_tax_classifications_transaction_id_fkey;
alter table public.transaction_tax_classifications add constraint transaction_tax_classifications_source_fkey
 foreign key(business_id,transaction_id) references public.tax_source_identities(business_id,id) on delete cascade;
alter table public.tax_classification_overrides drop constraint tax_classification_overrides_transaction_id_fkey;
alter table public.tax_classification_overrides add constraint tax_classification_overrides_source_fkey
 foreign key(business_id,transaction_id) references public.tax_source_identities(business_id,id) on delete cascade;
alter table public.tax_classification_run_items drop constraint tax_classification_run_items_stable_transaction_id_fkey;
alter table public.tax_classification_run_items add constraint tax_classification_run_items_source_fkey
 foreign key(business_id,stable_transaction_id) references public.tax_source_identities(business_id,id) on delete restrict;
alter table public.tax_adjustments drop constraint tax_adjustments_source_transaction_id_fkey;
alter table public.tax_adjustments add constraint tax_adjustments_tax_source_fkey
 foreign key(business_id,source_transaction_id) references public.tax_source_identities(business_id,id) on delete set null(source_transaction_id);

create function public.replace_tax_qbo_history_entity(p_business_id uuid,p_realm_id text,p_qbo_env text,
 p_entity text,p_tax_year integer,p_snapshot_at timestamptz,p_rows jsonb) returns void
language plpgsql security invoker set search_path=public as $$
declare r public.tax_qbo_history%rowtype; v_bank_id uuid; v_existing boolean;
begin
 if p_tax_year is null or p_tax_year not between 2000 and 2100 or p_snapshot_at is null
 or p_entity is null or p_entity not in ('Purchase','Bill','VendorCredit','JournalEntry','Deposit','RefundReceipt','CreditMemo')
 or not exists(select 1 from public.quickbooks_tokens where business_id=p_business_id and realm_id=p_realm_id
   and qbo_env=p_qbo_env and is_active and status='active') then raise exception 'invalid_tax_history_scope'; end if;
 perform pg_advisory_xact_lock(hashtextextended('tax-history:'||p_business_id::text||':'||p_qbo_env||':'||p_realm_id||':'||p_entity||':'||p_tax_year::text,0));
 if jsonb_typeof(p_rows) is distinct from 'array' or exists(
 select 1 from jsonb_populate_recordset(null::public.tax_qbo_history,p_rows) x
 where x.business_id is distinct from p_business_id or x.realm_id is distinct from p_realm_id
 or x.qbo_env is distinct from p_qbo_env or x.qbo_txn_type is distinct from p_entity
 or x.date is null or extract(year from x.date)<>p_tax_year
 or x.bank_context->>'id' is distinct from x.id::text
 or x.bank_context->>'business_id' is distinct from p_business_id::text
 or x.bank_context->>'date' is distinct from x.date::text
 or x.bank_context#>>'{raw,tax_history,transactionId}' is distinct from x.id::text
 or x.bank_context#>>'{raw,tax_history,businessId}' is distinct from p_business_id::text
 or x.bank_context#>>'{raw,tax_history,qboTxnId}' is distinct from x.qbo_txn_id
 or x.bank_context#>>'{raw,tax_history,qboTxnType}' is distinct from p_entity
 or x.bank_context#>>'{raw,tax_history,qboLineId}' is distinct from x.qbo_line_id
 or x.bank_context#>>'{raw,tax_history,metadata,realm_id}' is distinct from p_realm_id
 or x.bank_context#>>'{raw,tax_history,metadata,qbo_env}' is distinct from p_qbo_env
 ) then raise exception 'invalid_tax_history_rows'; end if;
 if exists(select 1 from jsonb_populate_recordset(null::public.tax_qbo_history,p_rows) x
 join public.tax_source_identities i on i.id=x.id where i.business_id<>p_business_id or i.source_kind<>'quickbooks_history')
 or exists(select 1 from jsonb_populate_recordset(null::public.tax_qbo_history,p_rows) x join public.tax_qbo_history h on h.id=x.id
 where row(h.business_id,h.qbo_env,h.realm_id,h.qbo_txn_type,h.qbo_txn_id,h.qbo_line_id)
 is distinct from row(x.business_id,x.qbo_env,x.realm_id,x.qbo_txn_type,x.qbo_txn_id,x.qbo_line_id))
 then raise exception 'tax_history_identity_conflict' using errcode='23505'; end if;
 update public.tax_qbo_history h set status='inactive',updated_at=now()
 where h.business_id=p_business_id and h.realm_id=p_realm_id and h.qbo_env=p_qbo_env and h.qbo_txn_type=p_entity
 and extract(year from h.date)=p_tax_year and h.updated_at<=p_snapshot_at
 and not exists(select 1 from jsonb_populate_recordset(null::public.tax_qbo_history,p_rows) x
 where x.qbo_txn_id=h.qbo_txn_id and x.qbo_line_id=h.qbo_line_id);
 for r in select * from jsonb_populate_recordset(null::public.tax_qbo_history,p_rows) loop
   -- Choose a canonical source once per document. Existing bank decisions retain
   -- their UUID; a later bank match cannot replace reviewed historical lines.
   select canonical_bank_transaction_id into v_bank_id from public.tax_qbo_history
    where business_id=p_business_id and realm_id=p_realm_id and qbo_env=p_qbo_env
      and qbo_txn_type=p_entity and qbo_txn_id=r.qbo_txn_id limit 1;
   v_existing:=found;
   if not v_existing then
    select q.transaction_id into v_bank_id from public.qbo_posted_transactions q
    join public.bank_transactions b on b.business_id=q.business_id and b.id=q.transaction_id
    where q.business_id=p_business_id and q.realm_id=p_realm_id and q.qbo_env=p_qbo_env
    and q.qbo_txn_type=p_entity and q.qbo_txn_id=r.qbo_txn_id and q.status='posted'
    and not b.is_archived and not b.pending order by q.posted_at desc nulls last limit 1;
   end if;
   insert into public.tax_qbo_history(id,business_id,realm_id,qbo_env,qbo_txn_type,qbo_txn_id,qbo_line_id,date,bank_context,canonical_bank_transaction_id,status,source_updated_at,updated_at)
   values(r.id,r.business_id,r.realm_id,r.qbo_env,r.qbo_txn_type,r.qbo_txn_id,r.qbo_line_id,r.date,r.bank_context,v_bank_id,r.status,r.source_updated_at,r.updated_at)
   on conflict(business_id,qbo_env,realm_id,qbo_txn_type,qbo_txn_id,qbo_line_id) do update
   set date=excluded.date,
       bank_context=jsonb_set(jsonb_set(excluded.bank_context,'{id}',to_jsonb(tax_qbo_history.id::text)),'{raw,tax_history,transactionId}',to_jsonb(tax_qbo_history.id::text)),status=excluded.status,
       source_updated_at=excluded.source_updated_at,updated_at=excluded.updated_at
   where tax_qbo_history.updated_at<=excluded.updated_at and tax_qbo_history.source_updated_at<=excluded.source_updated_at;
 end loop;
end $$;
revoke all on function public.replace_tax_qbo_history_entity(uuid,text,text,text,integer,timestamptz,jsonb) from public,anon,authenticated;
grant execute on function public.replace_tax_qbo_history_entity(uuid,text,text,text,integer,timestamptz,jsonb) to service_role;

-- Same row shape as bank_transactions keeps existing Tax review RPC contracts.
-- This is a read-only adapter; no synthetic row is inserted into the bank feed.
create view public.tax_transaction_bank_context with(security_invoker=true) as
 select (jsonb_populate_record(null::public.bank_transactions,to_jsonb(b)||jsonb_build_object('raw',coalesce(b.raw,'{}'::jsonb)-'tax_history'-'tax_source_kind'))).* from public.bank_transactions b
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
 select (jsonb_populate_record(null::public.bank_transactions,h.bank_context||jsonb_build_object('id',h.id,'is_archived',h.status<>'posted'))).*
 from public.tax_qbo_history h join public.quickbooks_tokens t
  on t.business_id=h.business_id and t.realm_id=h.realm_id and t.qbo_env=h.qbo_env and t.is_active and t.status='active'
 where h.canonical_bank_transaction_id is null or not exists(
  select 1 from public.bank_transactions b where b.id=h.canonical_bank_transaction_id and b.business_id=h.business_id and not b.pending and not b.is_archived
 );
revoke all on public.tax_transaction_bank_context from public,anon,authenticated;
grant select on public.tax_transaction_bank_context to service_role;

-- Retarget only the installed Tax readers/review functions; preserve signatures,
-- body validations, security attributes, owners, and existing ACLs.
do $$
declare p record; ddl text;
begin
 for p in select oid,proname from pg_proc where pronamespace='public'::regnamespace and proname in (
  'apply_grouped_tax_deduction_decision','tax_vehicle_command_plan','get_tax_deduction_transaction_drilldown',
  'apply_bizzi_operator_tax_decision','guard_tax_classification_run_item_identity',
  'tax_vehicle_command_state','apply_grouped_tax_category_decision') loop
  ddl:=pg_get_functiondef(p.oid);
  if p.proname='guard_tax_classification_run_item_identity' then
   ddl:=replace(ddl,'public.bank_transactions','public.tax_source_identities');
  else ddl:=replace(ddl,'public.bank_transactions','public.tax_transaction_bank_context'); end if;
  execute ddl;
 end loop;
end $$;

create table public.tax_history_import_requests (
 id uuid primary key default gen_random_uuid(),business_id uuid not null references public.business_profiles(id) on delete cascade,
 tax_year integer not null check(tax_year between 2000 and 2100),
 status text not null default 'pending' check(status in ('pending','processing','completed','failed')),
 attempts integer not null default 0,error_code text,
 lease_until timestamptz, created_at timestamptz not null default now(),updated_at timestamptz not null default now()
);
create unique index tax_history_import_one_active on public.tax_history_import_requests(business_id,tax_year) where status in ('pending','processing');
alter table public.tax_history_import_requests enable row level security;
revoke all on public.tax_history_import_requests from public,anon,authenticated;
grant all on public.tax_history_import_requests to service_role;
create function public.claim_tax_history_imports(p_limit integer default 2) returns setof public.tax_history_import_requests
language plpgsql security invoker set search_path=public as $$
 begin
 update public.tax_history_import_requests set status='failed',error_code='import_attempts_exhausted',lease_until=null,updated_at=now()
 where status='processing' and lease_until<now() and attempts>=5;
 return query with picked as(select id from public.tax_history_import_requests
 where (status='pending' or(status='processing' and lease_until<now())) and attempts<5
 order by created_at limit greatest(1,least(p_limit,5)) for update skip locked)
 update public.tax_history_import_requests q set status='processing',attempts=attempts+1,
 lease_until=now()+interval '30 minutes',updated_at=now() from picked where q.id=picked.id returning q.*;
 end;
$$;
revoke all on function public.claim_tax_history_imports(integer) from public,anon,authenticated;
grant execute on function public.claim_tax_history_imports(integer) to service_role;
commit;
