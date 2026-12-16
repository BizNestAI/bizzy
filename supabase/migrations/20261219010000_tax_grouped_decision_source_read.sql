begin;
-- Materialize the current, tenant-scoped source eligibility once per command.
-- Repeated joins to the wide UNION/JSON adapter can produce expensive generic
-- PL/pgSQL plans for large historical questions. Keep its realm/environment and
-- deduplication predicates as the source of truth, without hydrating payloads.
do $migration$
declare
  target regprocedure := 'public.apply_grouped_tax_deduction_decision(uuid,integer,uuid,text,text,text,jsonb,text,jsonb,jsonb,jsonb,jsonb)'::regprocedure;
  ddl text;
  marker text := '  -- Validate that the caller supplied one unique item for every selected ID,';
  source_join text := 'public.tax_transaction_bank_context b';
  replacement text := '(select p_business_id as business_id, id, false as pending, false as is_archived from unnest(v_active_source_ids) id) b';
begin
  ddl := pg_get_functiondef(target);
  if position('v_active_source_ids uuid[]' in ddl)>0 then return; end if;
  if position(marker in ddl)=0 or
    (length(ddl)-length(replace(ddl,source_join,'')))/length(source_join)<>3 then
    raise exception 'unexpected_grouped_decision_source_contract';
  end if;
  ddl := replace(ddl,source_join,replacement);
  ddl := replace(ddl,E'declare\n',E'declare\n  v_active_source_ids uuid[];\n');
  ddl := replace(ddl,marker,$sql$
  select coalesce(array_agg(b.id), '{}'::uuid[]) into v_active_source_ids
  from public.tax_transaction_bank_context b
  where b.business_id=p_business_id and b.pending is not true and b.is_archived is not true;

$sql$ || marker);
  execute ddl;
  execute format('revoke all on function %s from public, anon, authenticated',target);
  execute format('grant execute on function %s to service_role',target);
end $migration$;
commit;
