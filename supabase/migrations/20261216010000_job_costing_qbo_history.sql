-- Read-only QuickBooks accounting history, independent of the Plaid workflow cutoff.
begin;
create table public.job_costing_qbo_history (
  id uuid primary key,
  business_id uuid not null,
  realm_id text not null,
  qbo_env text not null,
  qbo_txn_type text not null,
  qbo_txn_id text not null,
  date date not null,
  vendor text not null default '',
  description text not null default '',
  amount_minor bigint not null default 0,
  revenue_minor bigint not null default 0,
  cost_minor bigint not null default 0,
  gl_accounts jsonb not null default '[]',
  currency text,
  status text not null check (status in ('posted','inactive')),
  source_updated_at timestamptz not null,
  updated_at timestamptz not null default now(),
  unique (business_id,qbo_env,realm_id,qbo_txn_type,qbo_txn_id)
);
create index job_costing_qbo_history_scope_date on public.job_costing_qbo_history(business_id,qbo_env,realm_id,date);
alter table public.job_costing_qbo_history enable row level security;
revoke all on public.job_costing_qbo_history from public,anon,authenticated;
grant all on public.job_costing_qbo_history to service_role;

create function public.replace_job_costing_qbo_history_entity(
  p_business_id uuid,p_realm_id text,p_qbo_env text,p_entity text,
  p_start date,p_end date,p_snapshot_at timestamptz,p_rows jsonb
) returns void language plpgsql security invoker set search_path = public as $$
begin
  if p_snapshot_at is null or p_start is null or p_end is null or p_end < p_start or p_end - p_start > 365
    or p_entity is null or p_entity not in ('Invoice','SalesReceipt','CreditMemo','Purchase','Bill','VendorCredit','RefundReceipt','JournalEntry','Deposit','Payment','BillPayment','Transfer')
    or not exists(select 1 from public.quickbooks_tokens where business_id=p_business_id
      and realm_id=p_realm_id and qbo_env=p_qbo_env and is_active=true and status='active') then
    raise exception 'invalid_history_scope';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_business_id::text || ':' || p_qbo_env || ':' || p_realm_id || ':' || p_entity,0));
  if jsonb_typeof(p_rows) is distinct from 'array' or exists (
    select 1 from jsonb_populate_recordset(null::public.job_costing_qbo_history,p_rows) r
    where r.business_id is distinct from p_business_id or r.realm_id is distinct from p_realm_id
      or r.qbo_env is distinct from p_qbo_env or r.qbo_txn_type is distinct from p_entity
      or r.date is null or r.date < p_start or r.date > p_end
  ) then raise exception 'invalid_history_rows'; end if;
  -- UUIDs are local record identities, never authority to change another
  -- QuickBooks transaction. Reject a reused UUID before replacing any snapshot.
  if exists (
    select 1
    from jsonb_populate_recordset(null::public.job_costing_qbo_history,p_rows) incoming
    join public.job_costing_qbo_history existing on existing.id=incoming.id
    where row(existing.business_id,existing.qbo_env,existing.realm_id,existing.qbo_txn_type,existing.qbo_txn_id)
      is distinct from row(incoming.business_id,incoming.qbo_env,incoming.realm_id,incoming.qbo_txn_type,incoming.qbo_txn_id)
  ) then raise exception 'history_identity_conflict' using errcode='23505'; end if;
  update public.job_costing_qbo_history set status='inactive', updated_at=now()
    where business_id=p_business_id and realm_id=p_realm_id and qbo_env=p_qbo_env
      and qbo_txn_type=p_entity and date between p_start and p_end
      and updated_at <= p_snapshot_at
      and not exists (
        select 1 from jsonb_populate_recordset(null::public.job_costing_qbo_history,p_rows) incoming
        where row(incoming.business_id,incoming.qbo_env,incoming.realm_id,incoming.qbo_txn_type,incoming.qbo_txn_id)
          = row(job_costing_qbo_history.business_id,job_costing_qbo_history.qbo_env,job_costing_qbo_history.realm_id,job_costing_qbo_history.qbo_txn_type,job_costing_qbo_history.qbo_txn_id)
      );
  insert into public.job_costing_qbo_history
    select * from jsonb_populate_recordset(null::public.job_costing_qbo_history,p_rows)
    -- The natural key also fences concurrent writes that passed the UUID check
    -- before another scope inserted that UUID. A primary-key collision aborts
    -- the statement instead of selecting a foreign row as the update target.
    on conflict(business_id,qbo_env,realm_id,qbo_txn_type,qbo_txn_id) do update set
      date=excluded.date,vendor=excluded.vendor,description=excluded.description,
      amount_minor=excluded.amount_minor,revenue_minor=excluded.revenue_minor,cost_minor=excluded.cost_minor,
      gl_accounts=excluded.gl_accounts,currency=excluded.currency,status=excluded.status,
      source_updated_at=excluded.source_updated_at,updated_at=excluded.updated_at
    where job_costing_qbo_history.updated_at <= excluded.updated_at
      and job_costing_qbo_history.source_updated_at <= excluded.source_updated_at;
end $$;
revoke all on function public.replace_job_costing_qbo_history_entity(uuid,text,text,text,date,date,timestamptz,jsonb) from public,anon,authenticated;
grant execute on function public.replace_job_costing_qbo_history_entity(uuid,text,text,text,date,date,timestamptz,jsonb) to service_role;
commit;
