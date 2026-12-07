begin;
-- Keep the customer entry point unchanged. Staff writes require the scoped API
-- capability and this separate service-only function with an active staff check.
do $migration$
declare d text;
begin
  d := pg_get_functiondef('public.replace_tax_vehicle_mileage_entries(uuid,integer,uuid,uuid,uuid,jsonb)'::regprocedure);
  if position('begin' in d)=0 or position($old$'records'),'user',p_actor_user_id$old$ in d)=0 then
    raise exception 'Unexpected vehicle mileage function';
  end if;
  d := replace(d, 'public.replace_tax_vehicle_mileage_entries(', 'public.replace_admin_tax_vehicle_mileage_entries(');
  d := overlay(d placing $guard$begin
    if p_actor_user_id is null or not exists (
      select 1 from public.internal_staff_users
      where user_id=p_actor_user_id and active and role in ('owner_admin','accountant','operator')
    ) then raise exception 'vehicle_command_unauthorized' using errcode='42501'; end if;
  $guard$ from position('begin' in d) for length('begin'));
  d := replace(d, $old$'records'),'user',p_actor_user_id$old$, $new$'records'),'admin',p_actor_user_id$new$);
  execute d;
end $migration$;
revoke all on function public.replace_admin_tax_vehicle_mileage_entries(uuid,integer,uuid,uuid,uuid,jsonb) from public,anon,authenticated;
grant execute on function public.replace_admin_tax_vehicle_mileage_entries(uuid,integer,uuid,uuid,uuid,jsonb) to service_role;
commit;
