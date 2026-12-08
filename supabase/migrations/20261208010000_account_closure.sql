-- Account closure retains financial history. Never hard-delete auth.users here:
-- existing foreign keys would cascade into customer data.
begin;
alter table public.business_profiles add column account_closed_at timestamptz;
-- Disconnected credentials are erased; financial/integration history stays.
alter table public.plaid_items alter column plaid_access_token drop not null;
alter table public.quickbooks_tokens alter column access_token drop not null,
  alter column refresh_token drop not null;
create table public.account_closures (
  user_id uuid primary key references auth.users(id),
  state text not null default 'closing' check (state in ('closing','complete')),
  requested_at timestamptz not null default now(),
  completed_at timestamptz,
  last_attempt_at timestamptz,
  last_error text,
  lease_until timestamptz
);
alter table public.account_closures enable row level security;
revoke all on public.account_closures from public, anon, authenticated;
grant all on public.account_closures to service_role;

create function public.begin_account_closure(p_user_id uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  -- Serialize repeated requests; each closure is permanently tied to the old UID.
  perform 1 from auth.users where id = p_user_id for update;
  if not found then raise exception 'account_not_found'; end if;
  insert into public.account_closures(user_id) values(p_user_id) on conflict do nothing;
  update public.business_profiles set account_closed_at = coalesce(account_closed_at, now()),
    auto_post_to_quickbooks = false where user_id = p_user_id;
  update public.plaid_items set is_active = false, status = 'disconnected'
    where business_id in (select id from public.business_profiles where user_id = p_user_id);
  update public.plaid_accounts set is_active = false, connection_state = 'disconnected'
    where business_id in (select id from public.business_profiles where user_id = p_user_id);
  update public.quickbooks_tokens set is_active = false, status = 'disconnected'
    where business_id in (select id from public.business_profiles where user_id = p_user_id);
  -- Preserve processing/reconciling intents and receipts for audit/reconciliation.
  update public.bookkeeping_posting_jobs set state = 'cancelled', next_attempt_at = null,
    updated_at = now(), blocking_code = 'account_closed'
    where business_id in (select id from public.business_profiles where user_id = p_user_id)
      and state in ('scheduled','retry_scheduled','blocked','failed');
  update public.bookkeeping_interactive_posting_commands set state = 'blocked', next_attempt_at = null
    where business_id in (select id from public.business_profiles where user_id = p_user_id)
      and state in ('accepted', 'retryable_failure');
end $$;
revoke all on function public.begin_account_closure(uuid) from public, anon, authenticated;
grant execute on function public.begin_account_closure(uuid) to service_role;

-- Reject still-signed JWTs before PostgREST reads OR security-definer RPCs.
-- Preserve any existing deployment hook instead of silently replacing it.
create function public.check_account_closure() returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if auth.uid() is not null and exists(select 1 from public.account_closures where user_id = auth.uid()) then
    raise sqlstate '42501' using message = 'account_closed';
  end if;
end $$;
revoke all on function public.check_account_closure() from public;
grant execute on function public.check_account_closure() to authenticated, anon, service_role;
do $$
declare existing text;
begin
  select split_part(setting, '=', 2) into existing from pg_db_role_setting s
    cross join lateral unnest(s.setconfig) setting
    where s.setrole = 'authenticator'::regrole and setting like 'pgrst.db_pre_request=%'
      and split_part(setting, '=', 2) <> 'public.check_account_closure' limit 1;
  if existing is not null then
    raise exception 'Existing PostgREST pre-request hook must be composed with check_account_closure: %', existing;
  end if;
end $$;
alter role authenticator set pgrst.db_pre_request = 'public.check_account_closure';

-- RLS also fences Realtime/table access using an unexpired old JWT.
create function public.account_login_open() returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select not exists(select 1 from public.account_closures where user_id = auth.uid())
$$;
revoke all on function public.account_login_open() from public;
grant execute on function public.account_login_open() to authenticated;
create function public.account_business_open(p_id uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select exists(select 1 from public.business_profiles where id = p_id and account_closed_at is null)
$$;
revoke all on function public.account_business_open(uuid) from public;
grant execute on function public.account_business_open(uuid) to authenticated;
do $$ declare t record; begin
  for t in select tablename from pg_tables where schemaname = 'public'
    and rowsecurity and tablename <> 'account_closures'
  loop
    execute format('create policy account_closure_fence on public.%I as restrictive for all to authenticated using (public.account_login_open()) with check (public.account_login_open())', t.tablename);
    if t.tablename = 'business_profiles' then
      execute 'create policy closed_business_fence on public.business_profiles as restrictive for all to authenticated using (account_closed_at is null) with check (account_closed_at is null)';
    elsif exists(select 1 from information_schema.columns where table_schema = 'public' and table_name = t.tablename and column_name = 'business_id' and udt_name = 'uuid') then
      execute format('create policy closed_business_fence on public.%I as restrictive for all to authenticated using (business_id is null or public.account_business_open(business_id)) with check (business_id is null or public.account_business_open(business_id))', t.tablename);
    end if;
  end loop;
  if to_regclass('storage.objects') is not null then
    execute 'create policy account_closure_fence on storage.objects as restrictive for all to authenticated using (public.account_login_open()) with check (public.account_login_open())';
  end if;
end $$;

-- Late OAuth callbacks or workers must never reactivate a closed business.
create function public.freeze_closed_business() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if old.account_closed_at is not null then
    new.account_closed_at := old.account_closed_at;
    new.auto_post_to_quickbooks := false;
  end if;
  return new;
end $$;
create trigger freeze_closed_business before update on public.business_profiles
  for each row execute function public.freeze_closed_business();
create function public.freeze_closed_business_connection() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if exists(select 1 from public.business_profiles where id = new.business_id and account_closed_at is not null) then
    if tg_op = 'INSERT' then raise exception 'account_closed'; end if;
    if (to_jsonb(new)->>'plaid_access_token' is not null and
        to_jsonb(new)->>'plaid_access_token' is distinct from to_jsonb(old)->>'plaid_access_token') or
       (to_jsonb(new)->>'access_token' is not null and
        to_jsonb(new)->>'access_token' is distinct from to_jsonb(old)->>'access_token') or
       (to_jsonb(new)->>'refresh_token' is not null and
        to_jsonb(new)->>'refresh_token' is distinct from to_jsonb(old)->>'refresh_token') then
      raise exception 'account_closed';
    end if;
    new.is_active := false;
    new.status := 'disconnected';
  end if;
  return new;
end $$;
create trigger freeze_closed_plaid before insert or update on public.plaid_items
  for each row execute function public.freeze_closed_business_connection();
create trigger freeze_closed_quickbooks before insert or update on public.quickbooks_tokens
  for each row execute function public.freeze_closed_business_connection();
create function public.retain_closed_profile() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  -- Auth's profile-sync trigger must not replace retained contact details with
  -- the obfuscated email generated by soft deletion.
  if exists(select 1 from public.account_closures where user_id = old.id) then return old; end if;
  return new;
end $$;
create trigger retain_closed_profile before update on public.user_profiles
  for each row execute function public.retain_closed_profile();
create function public.freeze_closed_posting_job() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if new.state in ('scheduled','retry_scheduled') and exists(
    select 1 from public.business_profiles where id = new.business_id and account_closed_at is not null
  ) then
    new.state := 'cancelled';
    new.next_attempt_at := null;
    new.blocking_code := 'account_closed';
  end if;
  return new;
end $$;
create trigger freeze_closed_posting_job before insert or update on public.bookkeeping_posting_jobs
  for each row execute function public.freeze_closed_posting_job();
revoke all on function public.freeze_closed_business(), public.freeze_closed_business_connection(),
  public.retain_closed_profile(), public.freeze_closed_posting_job() from public, anon, authenticated;
notify pgrst, 'reload config';
notify pgrst, 'reload schema';
commit;
