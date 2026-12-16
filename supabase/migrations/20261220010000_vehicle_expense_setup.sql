begin;
-- Keep vehicle account recognition consistent with the application.
create or replace function public.tax_is_business_gas_account(account_name text)
returns boolean language sql immutable set search_path=public as $$
 select trim(regexp_replace(lower(replace(coalesce(account_name,''),'&',' and ')),'[^a-z0-9]+',' ','g')) = any(array[
 'fuel','gas','auto gas','auto fuel','vehicle gas','vehicle fuel','petrol','diesel','gasoline',
 'motor vehicle fuel','fuel expense','gas and fuel','automobile expense','auto expense','vehicle expense','vehicle expenses',
 'automobile gas','automobile fuel','automobile gasoline','automobile petrol','automobile diesel',
 'vehicle gasoline','vehicle petrol','vehicle diesel','motor vehicle gas','motor vehicle gasoline','motor vehicle petrol','motor vehicle diesel',
 'truck gas','truck fuel','truck gasoline','truck petrol','truck diesel','fleet gas','fleet fuel','fleet gasoline','fleet petrol','fleet diesel']);
$$;
revoke all on function public.tax_is_business_gas_account(text) from public,anon,authenticated;
grant execute on function public.tax_is_business_gas_account(text) to service_role;


do $scope$
declare definition text;
begin
 definition:=pg_get_functiondef('public.tax_vehicle_is_expense_scope(text,text,jsonb)'::regprocedure);
 if position('public.tax_is_business_gas_account(account_name)' in definition)=0 then
  if position('select coalesce(category' in definition)=0 then raise exception 'vehicle_expense_scope_patch_mismatch'; end if;
  execute replace(definition,'select coalesce(category','select public.tax_is_business_gas_account(account_name) or coalesce(category');
 end if;
end $scope$;

-- First-time setup may create the primary vehicle in the same atomic command.
-- Include its unassigned expenses even before that vehicle is persisted.
do $patch$
declare
 definition text;
 original text := '(select count(*) from public.tax_vehicles bv where bv.business_id=b and bv.status=''active'')=1';
 replacement text := '((select count(*) from public.tax_vehicles bv where bv.business_id=b and bv.status=''active'')=1 or (new_vehicle is not null and coalesce((i->>''primaryVehicle'')::boolean,false) and not exists(select 1 from public.tax_vehicles bv where bv.business_id=b and bv.status=''active'')))';
begin
 definition:=pg_get_functiondef('public.tax_vehicle_command_plan(uuid,integer,uuid,jsonb)'::regprocedure);
 if position(replacement in definition)>0 then return; end if;
 if (length(definition)-length(replace(definition,original,'')))/length(original) <> 1 then
  raise exception 'vehicle_setup_scope_patch_mismatch';
 end if;
 execute replace(definition,original,replacement);
end $patch$;
commit;
