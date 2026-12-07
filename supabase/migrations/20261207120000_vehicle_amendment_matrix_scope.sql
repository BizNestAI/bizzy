-- Annual method amendments operate on the current matrix. Historical vehicle
-- assignments may remain after a purchase is archived or otherwise excluded.
-- Preserve those records instead of rejecting the entire vehicle/year change.
do $$
declare
  definition text;
  original text := $old$if coalesce(matrix_ids,'[]'::jsonb) @> to_jsonb(c.transaction_id::text) is not true then raise exception 'vehicle_scope_outside_matrix' using errcode='42501';end if;$old$;
  replacement text := $new$if coalesce(matrix_ids,'[]'::jsonb) @> to_jsonb(c.transaction_id::text) is not true then
   if a='amend' then
    skipped:=skipped||jsonb_build_array(jsonb_build_object('transactionId',c.transaction_id,'reason','Outside current deductions matrix'));
    continue;
   end if;
   raise exception 'vehicle_scope_outside_matrix' using errcode='42501';
  end if;$new$;
begin
  definition := pg_get_functiondef('public.tax_vehicle_command_plan(uuid,integer,uuid,jsonb)'::regprocedure);
  if position(original in definition) > 0 then
    execute replace(definition, original, replacement);
  elsif position(replacement in definition) = 0 then
    raise exception 'vehicle_amendment_scope_patch_mismatch';
  end if;
end $$;
