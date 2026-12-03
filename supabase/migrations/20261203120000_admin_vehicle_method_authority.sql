begin;
-- Separate service-only entry points: retain customer membership checks unchanged.
-- The API additionally requires a business-bound Bookkeeping Access capability.
do $migration$
declare d text; old_guard text := $guard$if u is null or not exists(select 1 from public.business_profiles where id=b and user_id=u) and not exists(select 1 from public.user_business_link where business_id=b and user_id=u) then raise exception 'vehicle_command_unauthorized' using errcode='42501';end if;$guard$;
 staff_guard text := $guard$if u is null or not exists(select 1 from public.internal_staff_users where user_id=u and active and role in ('owner_admin','accountant','operator')) then raise exception 'vehicle_command_unauthorized' using errcode='42501';end if;$guard$;
begin
 d := pg_get_functiondef('public.preview_tax_vehicle_command(uuid,integer,uuid,jsonb)'::regprocedure);
 if position(old_guard in d)=0 then raise exception 'Unexpected vehicle preview authorization';end if;
 d := replace(d, 'public.preview_tax_vehicle_command(', 'public.preview_admin_tax_vehicle_method(');
 d := replace(d,old_guard,staff_guard||$guard$
 if i->>'action' is distinct from 'amend' then raise exception 'vehicle_command_unauthorized' using errcode='42501';end if;
 $guard$);
 execute d;
 d := pg_get_functiondef('public.apply_tax_vehicle_command(uuid,integer,uuid,uuid,text)'::regprocedure);
 if position(old_guard in d)=0 or position($check$x:=jsonb_set(x,'{metadata,decision_at}'$check$ in d)=0
 or position($check$source='user',metadata=x->'metadata'$check$ in d)=0 then raise exception 'Unexpected vehicle apply authority';end if;
 d := replace(d,'public.apply_tax_vehicle_command(', 'public.apply_admin_tax_vehicle_method(');
 d := replace(d,old_guard,staff_guard);
 d := replace(d, 'if p.consumed_at is not null then', $guard$if p.choices->>'action' is distinct from 'amend' then raise exception 'vehicle_command_unauthorized' using errcode='42501';end if;
 if p.consumed_at is not null then$guard$);
 d := replace(d,$old$'vehicle_year_amendment','customer'$old$,$new$'vehicle_year_amendment','bizzi_operator'$new$);
 d := replace(d,$old$x:=jsonb_set(x,'{metadata,decision_at}'$old$,$new$x:=x||jsonb_build_object('source','bizzi_operator','classification_status',case when x->>'classification_status'='user_confirmed' then 'bizzi_operator_confirmed' else x->>'classification_status' end);
  x:=jsonb_set(x,'{metadata,decision_at}'$new$);
 d := replace(d,$old$to_jsonb(c),x,'user',p.choices$old$,$new$to_jsonb(c),x,'bizzi_operator',p.choices$new$);
 d := replace(d,$old$source='user',metadata=x->'metadata'$old$,$new$source='bizzi_operator',metadata=x->'metadata'$new$);
 execute d;
end $migration$;
revoke all on function public.preview_admin_tax_vehicle_method(uuid,integer,uuid,jsonb),public.apply_admin_tax_vehicle_method(uuid,integer,uuid,uuid,text) from public,anon,authenticated;
grant execute on function public.preview_admin_tax_vehicle_method(uuid,integer,uuid,jsonb),public.apply_admin_tax_vehicle_method(uuid,integer,uuid,uuid,text) to service_role;
commit;
