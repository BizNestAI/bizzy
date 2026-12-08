-- Read-only release/operations checks. Apply the migration BEFORE deploying
-- the API, then deploy the API/worker and frontend. No accounts are closed by
-- applying the migration. Test real deletion only with a disposable account.
select user_id, state, requested_at, completed_at, last_attempt_at, last_error, lease_until
from public.account_closures order by requested_at desc;

select b.id, b.account_closed_at, b.auto_post_to_quickbooks,
  (select count(*) from public.bookkeeping_posting_jobs j where j.business_id=b.id
    and j.state in ('scheduled','retry_scheduled')) as unexpected_scheduled_jobs,
  (select count(*) from public.plaid_items p where p.business_id=b.id and p.is_active) as unexpected_active_plaid,
  (select count(*) from public.quickbooks_tokens q where q.business_id=b.id and q.is_active) as unexpected_active_qbo
from public.business_profiles b where b.account_closed_at is not null;

select p.oid::regprocedure, p.prosecdef, p.proacl
from pg_proc p join pg_namespace n on n.oid=p.pronamespace
where n.nspname='public' and p.proname in
 ('begin_account_closure','check_account_closure','account_login_open','account_business_open');

select r.rolname, s.setdatabase, s.setconfig from pg_db_role_setting s
join pg_roles r on r.oid=s.setrole where r.rolname='authenticator';

select schemaname, tablename, policyname, permissive, roles
from pg_policies where policyname in ('account_closure_fence','closed_business_fence')
order by schemaname, tablename, policyname;
