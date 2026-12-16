begin;
-- Permit explicit Meals review through the existing atomic category command.
-- Preserve its preview membership, tenant scope, locks and idempotency checks.
do $patch$
declare
  definition text;
  marker text := 'coalesce(p_rule->>''tax_category'','''') not in (';
  replacement text := '(coalesce(p_rule->>''tax_category'','''') <> ''business_meals'' and coalesce(p_rule->>''tax_category'','''') not in (';
begin
  definition := pg_get_functiondef('public.apply_grouped_tax_category_decision(uuid,integer,uuid,text,text,text,jsonb,text,jsonb,jsonb,jsonb,jsonb)'::regprocedure);
  if position('invalid_meals_category_treatment' in definition) > 0 then return; end if;
  if (length(definition)-length(replace(definition,marker,'')))/length(marker) <> 1 then
    raise exception 'meals_category_patch_mismatch';
  end if;
  -- Close the additional conjunction immediately before the reason check.
  definition := replace(definition, marker, replacement);
  if position('or nullif(trim(p_override_reason)' in definition) = 0 then
    raise exception 'meals_category_reason_patch_mismatch';
  end if;
  definition := replace(definition, 'or nullif(trim(p_override_reason)', ') or nullif(trim(p_override_reason)');
  definition := replace(definition, '  -- Serialize duplicate/submitted-again', $guard$
  if p_rule->>'tax_category' = 'business_meals' and (
    p_scope->>'decision_type' is distinct from 'category_confirmation'
    or p_rule->>'deductibility_status' is distinct from 'partially_deductible'
    or (p_rule->>'default_deductible_percent')::numeric is distinct from 50
    or p_rule->'treatment'->>'type' is distinct from 'business_meals_business_purpose_confirmed'
    or exists (select 1 from jsonb_array_elements(p_items) item where
      item->>'tax_category' is distinct from 'business_meals'
      or item->>'deductibility_status' is distinct from 'partially_deductible'
      or (item->>'deductible_percent')::numeric is distinct from 50
      or coalesce(item->'tax_treatment'->>'type',item->>'tax_treatment') is distinct from 'business_meals_business_purpose_confirmed')
  ) then raise exception 'invalid_meals_category_treatment' using errcode='22023'; end if;
  -- Serialize duplicate/submitted-again$guard$);
  if position('invalid_meals_category_treatment' in definition)=0 then raise exception 'meals_category_guard_patch_mismatch'; end if;
  execute definition;
end $patch$;
-- CREATE OR REPLACE preserves existing restricted function privileges.
commit;
