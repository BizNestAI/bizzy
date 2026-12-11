-- PostgREST repeats OR filters against the UPDATE representation. Keep the
-- lease predicate inside one atomic SQL statement, without a second API filter.
begin;
create or replace function public.claim_account_closure_lease(
  p_user_id uuid, p_now timestamptz, p_lease_until timestamptz
) returns table(user_id uuid)
language sql security definer set search_path = public, pg_temp as $$
  update public.account_closures as c
  set lease_until = p_lease_until, last_attempt_at = p_now
  where c.user_id = p_user_id and c.state = 'closing'
    and (c.lease_until is null or c.lease_until < p_now)
    and p_lease_until > p_now
  returning c.user_id;
$$;
revoke all on function public.claim_account_closure_lease(uuid,timestamptz,timestamptz) from public, anon, authenticated;
grant execute on function public.claim_account_closure_lease(uuid,timestamptz,timestamptz) to service_role;
notify pgrst, 'reload schema';
commit;
