begin;
-- Preserve tenant, preview ownership, membership, protected rows and service-role grants.
-- Match the confirmation authority already computed by statusForActor.
do $migration$
declare target regprocedure; definition text;
  old_predicate text := $old$i.classification_status is distinct from 'user_confirmed'$old$;
  new_predicate text := $new$i.classification_status is distinct from (
         case when p_override_source = 'user' then 'user_confirmed'
              when p_override_source in ('admin','operator','bizzi_operator') then 'bizzi_operator_confirmed'
              when p_override_source = 'cpa' then 'cpa_confirmed'
              else null end)$new$;
begin
  foreach target in array array[
    'public.apply_grouped_tax_deduction_decision(uuid,integer,uuid,text,text,text,jsonb,text,jsonb,jsonb,jsonb,jsonb)'::regprocedure,
    'public.apply_grouped_tax_category_decision(uuid,integer,uuid,text,text,text,jsonb,text,jsonb,jsonb,jsonb,jsonb)'::regprocedure
  ] loop
    definition := pg_get_functiondef(target);
    if position(new_predicate in definition) > 0 then continue; end if;
    if position(old_predicate in definition) = 0 then
      raise exception 'Unexpected grouped question authority guard in %', target;
    end if;
    definition := replace(definition, old_predicate, new_predicate);
    definition := replace(definition, $old$where c.classification_status in ('user_confirmed', 'cpa_confirmed')$old$, $new$where c.classification_status in ('user_confirmed', 'cpa_confirmed', 'bizzi_operator_confirmed')$new$);
    execute definition;
  end loop;
end $migration$;
-- Vehicle election records must also retain staff authority rather than calling
-- a staff decision a customer election.
do $migration$
declare
 target regprocedure := 'public.apply_grouped_tax_vehicle_decision_from_preview(uuid,uuid,integer,uuid,text,text,text,text,jsonb,text,jsonb,jsonb,jsonb,jsonb,jsonb)'::regprocedure;
 definition text;
 old_value text := $old$'tax_workspace_question','customer',coalesce$old$;
 new_value text := $new$'tax_workspace_question',case when p_override_source = 'cpa' then 'cpa' when p_override_source in ('admin','operator','bizzi_operator') then 'bizzi_operator' else 'customer' end,coalesce$new$;
begin
 definition := pg_get_functiondef(target);
 if position(new_value in definition) > 0 then return; end if;
 if position(old_value in definition) = 0 then raise exception 'Unexpected vehicle election authority in %', target; end if;
 execute replace(definition, old_value, new_value);
end $migration$;
commit;
