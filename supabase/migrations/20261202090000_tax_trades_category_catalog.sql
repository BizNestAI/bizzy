begin;
-- Extend only the service-only category allowlists. No classification backfill,
-- rate changes, grants or relaxation of current-preview/tenant/save safeguards.
do $migration$
declare target regprocedure; definition text;
begin
  foreach target in array array[
    'public.tax_category_resolution_facts(jsonb)'::regprocedure,
    'public.apply_grouped_tax_category_decision(uuid,integer,uuid,text,text,text,jsonb,text,jsonb,jsonb,jsonb,jsonb)'::regprocedure
  ] loop
    definition := pg_get_functiondef(target);
    if position($new$'supplies','office_expense','advertising','bank_fees','interest_expense','taxes_licenses','legal_professional','business_insurance','software_subscriptions','equipment_rental','rent_lease','personal_expense','entertainment','contract_labor','job_materials','small_tools','repairs_maintenance','licenses_permits','waste_disposal_job_costs','payment_processing_fees','equipment_fuel','safety_supplies','uniforms_work_clothing','education_training','utilities'$new$ in definition) > 0 then continue; end if;
    if position($old$'supplies','office_expense','advertising','bank_fees','interest_expense','taxes_licenses','legal_professional','business_insurance','software_subscriptions','equipment_rental','rent_lease','personal_expense','entertainment'$old$ in definition) = 0 then
      raise exception 'Unexpected category allowlist in %; review migration before proceeding', target;
    end if;
    execute replace(definition, $old$'supplies','office_expense','advertising','bank_fees','interest_expense','taxes_licenses','legal_professional','business_insurance','software_subscriptions','equipment_rental','rent_lease','personal_expense','entertainment'$old$, $new$'supplies','office_expense','advertising','bank_fees','interest_expense','taxes_licenses','legal_professional','business_insurance','software_subscriptions','equipment_rental','rent_lease','personal_expense','entertainment','contract_labor','job_materials','small_tools','repairs_maintenance','licenses_permits','waste_disposal_job_costs','payment_processing_fees','equipment_fuel','safety_supplies','uniforms_work_clothing','education_training','utilities'$new$);
  end loop;
end $migration$;
commit;
