-- Extend the existing interest mapping; do not approve business use or change
-- percentages. The source reader separately excludes posted liability lines.
begin;
do $$
begin
  if not exists (select 1 from public.tax_deduction_rules
    where business_id is null and rule_code = 'loan_interest_review_gl_v3'
      and tax_year = 2026 and jurisdiction = 'federal' and is_active
      and tax_category = 'interest_expense' and requires_review
      and default_deductible_percent = 100
      and jsonb_typeof(match_conditions->'qbo_account_name_keys') = 'array') then
    raise exception 'Expected active reviewed interest rule is missing';
  end if;
end $$;
update public.tax_deduction_rules
set match_conditions = jsonb_set(match_conditions, '{qbo_account_name_keys}',
  (select jsonb_agg(distinct alias) from jsonb_array_elements(
    (match_conditions->'qbo_account_name_keys') || '["car loan interest"]'::jsonb) alias))
where business_id is null and rule_code = 'loan_interest_review_gl_v3'
  and tax_year = 2026 and jurisdiction = 'federal' and is_active
  and tax_category = 'interest_expense' and requires_review
  and default_deductible_percent = 100;
commit;
