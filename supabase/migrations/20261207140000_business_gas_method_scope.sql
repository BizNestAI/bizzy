begin;
-- Exact fuel aliases shared with the application; never match natural gas utilities.
create or replace function public.tax_is_business_gas_account(account_name text)
returns boolean language sql immutable set search_path=public as $$
 select trim(regexp_replace(lower(replace(coalesce(account_name,''),'&',' and ')),'[^a-z0-9]+',' ','g')) = any(array[
 'fuel','gas','auto gas','auto fuel','vehicle gas','vehicle fuel','petrol','diesel','gasoline',
 'motor vehicle fuel','fuel expense','gas and fuel','automobile expense','auto expense',
 'automobile gas','automobile fuel','automobile gasoline','automobile petrol','automobile diesel',
 'vehicle gasoline','vehicle petrol','vehicle diesel','motor vehicle gas','motor vehicle gasoline','motor vehicle petrol','motor vehicle diesel',
 'truck gas','truck fuel','truck gasoline','truck petrol','truck diesel','fleet gas','fleet fuel','fleet gasoline','fleet petrol','fleet diesel']);
$$;
revoke all on function public.tax_is_business_gas_account(text) from public,anon,authenticated;
grant execute on function public.tax_is_business_gas_account(text) to service_role;

-- Annual changes include unassigned business gas in the current matrix. No
-- assignment records or classifications are inserted, so identities cannot duplicate.
do $$
declare definition text;
 original text := $old$(a='amend' and coalesce(ta.vehicle_id::text,t.metadata->>'vehicle_id')=v.id::text and coalesce(t.metadata->>'vehicle_scope_released','false')<>'true')$old$;
 replacement text := $new$(a='amend' and coalesce(t.metadata->>'vehicle_scope_released','false')<>'true' and (
    coalesce(ta.vehicle_id::text,t.metadata->>'vehicle_id')=v.id::text
    or (ta.vehicle_id is null and nullif(t.metadata->>'vehicle_id','') is null
      and public.tax_is_business_gas_account(t.source_qbo_account_name)
      and (select count(*) from public.tax_vehicles bv where bv.business_id=b and bv.status='active')=1)))$new$;
 before_original text := $old$  md:=coalesce(c.metadata,'{}')||jsonb_build_object('decision_actor_id',u$old$;
 before_replacement text := $new$  -- Read-side business defaults already contribute this amount to the matrix.
  -- Preview must compare against the same effective prior method, not the
  -- unresolved classification's stored zero.
  if a='amend' and public.tax_is_business_gas_account(c.source_qbo_account_name)
    and nullif(c.metadata->>'vehicle_id','') is null and not exists(select 1 from public.tax_vehicle_transaction_assignments ba where ba.business_id=b and ba.tax_year=y and ba.transaction_id=c.transaction_id)
    and e.id is not null and not is_manual then
   c.deductible_amount:=case when e.method='standard_mileage' then 0 else round(abs(c.book_amount)*e.business_use_percent/100,2) end;
  end if;
  md:=coalesce(c.metadata,'{}')||jsonb_build_object('decision_actor_id',u$new$;
begin
 definition:=pg_get_functiondef('public.tax_vehicle_command_plan(uuid,integer,uuid,jsonb)'::regprocedure);
 if position(original in definition)>0 and position(before_original in definition)>0 then
  execute replace(replace(definition,original,replacement),before_original,before_replacement);
 elsif position(replacement in definition)=0 or position(before_replacement in definition)=0 then
  raise exception 'business_gas_method_scope_patch_mismatch';
 end if;
end $$;
commit;
