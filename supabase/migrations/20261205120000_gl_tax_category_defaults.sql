begin;
-- Preserve the live preview, membership, actor and protected-authority checks.
-- Older application releases remain compatible and create no default.
do $migration$
declare
  target regprocedure := 'public.apply_grouped_tax_category_decision(uuid,integer,uuid,text,text,text,jsonb,text,jsonb,jsonb,jsonb,jsonb)'::regprocedure;
  definition text := pg_get_functiondef(target);
  anchor text := $anchor$  select jsonb_build_object(
    'category_transaction_count', count(*)::integer,$anchor$;
  addition text := $addition$  -- A completed ordinary GL decision also establishes an editable future estimate.
  -- Dedicated rent, utilities and vehicle workflows retain their existing rules.
  if p_scope->>'decision_type' = 'category_confirmation'
     and p_rule->>'version' = 'tax-gl-category-default-v1' then
    if p_rule->>'tax_category' not in ('supplies','office_expense','advertising','bank_fees','interest_expense','taxes_licenses','legal_professional','business_insurance','software_subscriptions','contract_labor','job_materials','small_tools','repairs_maintenance','licenses_permits','waste_disposal_job_costs','payment_processing_fees','equipment_fuel','safety_supplies','uniforms_work_clothing','education_training','personal_expense','entertainment')
       or p_rule->'match_conditions' is distinct from jsonb_build_object('qbo_account_ids',jsonb_build_array(v_account_id))
       or p_rule->>'rule_code' is distinct from 'gl_category_default_' || v_account_id
       or exists (select 1 from jsonb_array_elements(p_items) i
          where i->>'tax_category' is distinct from p_rule->>'tax_category'
             or (i->>'deductible_percent')::numeric is distinct from (p_rule->>'default_deductible_percent')::numeric)
       or (p_rule->>'default_deductible_percent')::numeric is distinct from
          (case when p_rule->>'tax_category' in ('personal_expense','entertainment') then 0 else 100 end)
       or p_rule->>'deductibility_status' is distinct from
          (case when p_rule->>'tax_category' in ('personal_expense','entertainment') then 'nondeductible' else 'fully_deductible' end)
       or p_rule->'treatment'->>'type' is distinct from
          (case when p_rule->>'tax_category' in ('personal_expense','entertainment') then 'category_nondeductible_confirmed' else 'category_business_purchase_confirmed' end)
    then raise exception 'invalid_gl_category_default' using errcode='22023'; end if;
    perform pg_advisory_xact_lock(hashtextextended(p_business_id::text || ':' || p_tax_year::text || ':gl-category-default:' || v_account_id, 0));
  select * into v_rule
  from public.tax_deduction_rules
  where business_id = p_business_id
    and tax_year = p_tax_year
    and scope = 'business_override'
    and rule_code = v_rule_code
    and is_active is true
  order by updated_at desc nulls last, id desc
  limit 1
  for update;

  if found then
    update public.tax_deduction_rules
    set
      bookkeeping_category = p_rule->>'bookkeeping_category',
      qbo_account_type = p_rule->>'qbo_account_type',
      qbo_account_subtype = p_rule->>'qbo_account_subtype',
      match_conditions = coalesce(p_rule->'match_conditions', '{}'::jsonb),
      tax_category = p_rule->>'tax_category',
      deductibility_status = p_rule->>'deductibility_status',
      default_deductible_percent = (p_rule->>'default_deductible_percent')::numeric,
      treatment = coalesce(p_rule->'treatment', '{}'::jsonb),
      requires_review = coalesce((p_rule->>'requires_review')::boolean, false),
      priority = coalesce((p_rule->>'priority')::integer, 5),
      explanation = p_rule->>'explanation',
      source_reference = p_rule->>'source_reference',
      source_url = p_rule->>'source_url',
      effective_from = (p_rule->>'effective_from')::date,
      effective_to = nullif(p_rule->>'effective_to', '')::date,
      version = p_rule->>'version',
      updated_at = now()
    where id = v_rule.id
    returning * into v_rule;
  else
    insert into public.tax_deduction_rules (
      business_id, scope, rule_code, tax_year, jurisdiction, entity_type,
      bookkeeping_category, qbo_account_type, qbo_account_subtype, match_conditions,
      tax_category, deductibility_status, default_deductible_percent, treatment,
      requires_review, priority, explanation, source_reference, source_url,
      verified_at, effective_from, effective_to, is_active, version
    ) values (
      p_business_id, 'business_override', v_rule_code, p_tax_year,
      coalesce(p_rule->>'jurisdiction', 'federal'), nullif(p_rule->>'entity_type', ''),
      p_rule->>'bookkeeping_category', nullif(p_rule->>'qbo_account_type', ''), nullif(p_rule->>'qbo_account_subtype', ''), coalesce(p_rule->'match_conditions', '{}'::jsonb),
      p_rule->>'tax_category', p_rule->>'deductibility_status', (p_rule->>'default_deductible_percent')::numeric, coalesce(p_rule->'treatment', '{}'::jsonb),
      coalesce((p_rule->>'requires_review')::boolean, false), coalesce((p_rule->>'priority')::integer, 5), p_rule->>'explanation', p_rule->>'source_reference', nullif(p_rule->>'source_url', ''),
      nullif(p_rule->>'verified_at', '')::timestamptz, (p_rule->>'effective_from')::date, nullif(p_rule->>'effective_to', '')::date, true, p_rule->>'version'
    )
    returning * into v_rule;
  end if;

  end if;

$addition$;
begin
  if position('-- A completed ordinary GL decision also establishes an editable future estimate.' in definition)>0 then return; end if;
  if position(anchor in definition)=0 or position('jsonb_array_length(v_classifications) <> v_target_count' in definition)=0
     or position('v_rule public.tax_deduction_rules%rowtype' in definition)=0 then
    raise exception 'GL category defaults precondition failed: unexpected category apply definition';
  end if;
  execute replace(definition,anchor,addition || anchor);
end $migration$;
-- Recover only genuine completed category answers whose entire saved result
-- agrees, whose GL identity is still current, and whose history is unambiguous.
-- Never derive defaults from an automatic classification or overwrite a rule.
with answers as (
 select o.*, o.scope->>'qbo_account_id' account_id,
        o.scope->>'qbo_account_name' account_name,
        o.result->'classifications'->0->>'tax_category' category
 from public.tax_grouped_deduction_decision_operations o
 where o.status='completed' and o.scope->>'decision_type'='category_confirmation'
   and nullif(o.scope->>'qbo_account_id','') is not null
   and nullif(o.scope->>'qbo_account_name','') is not null
   and jsonb_array_length(coalesce(o.result->'classifications','[]'::jsonb))>0
), consistent as (
 select a.* from answers a
 where a.category in ('supplies','office_expense','advertising','bank_fees','interest_expense','taxes_licenses','legal_professional','business_insurance','software_subscriptions','contract_labor','job_materials','small_tools','repairs_maintenance','licenses_permits','waste_disposal_job_costs','payment_processing_fees','equipment_fuel','safety_supplies','uniforms_work_clothing','education_training','personal_expense','entertainment')
 and not exists (select 1 from jsonb_array_elements(a.result->'classifications') i
   left join public.transaction_tax_classifications c
     on c.id=(i->>'id')::uuid and c.business_id=a.business_id and c.tax_year=a.tax_year
   where i->>'tax_category' is distinct from a.category
      or (i->>'deductible_percent')::numeric is distinct from
        (case when a.category in ('personal_expense','entertainment') then 0 else 100 end)
      or coalesce(c.source_qbo_account_id,c.metadata->>'source_qbo_account_id') is distinct from a.account_id
      or c.tax_category is distinct from a.category)
 and not exists (select 1 from answers other where other.business_id=a.business_id
   and other.tax_year=a.tax_year and other.account_id=a.account_id and other.category is distinct from a.category)
), latest as (
 select distinct on (business_id,tax_year,account_id) * from consistent order by business_id,tax_year,account_id,created_at desc,id desc
)
insert into public.tax_deduction_rules (
 business_id,scope,rule_code,tax_year,jurisdiction,bookkeeping_category,match_conditions,
 tax_category,deductibility_status,default_deductible_percent,treatment,requires_review,priority,
 explanation,source_reference,effective_from,is_active,version
)
select a.business_id,'business_override','gl_category_default_' || a.account_id,a.tax_year,'federal',
 a.account_name,jsonb_build_object('qbo_account_ids',jsonb_build_array(a.account_id)),a.category,
 case when a.category in ('personal_expense','entertainment') then 'nondeductible' else 'fully_deductible' end,
 case when a.category in ('personal_expense','entertainment') then 0 else 100 end,
 jsonb_build_object('type',case when a.category in ('personal_expense','entertainment') then 'category_nondeductible_confirmed' else 'category_business_purchase_confirmed' end),
 false,5,'Default recovered from a completed GL category decision.',
 'gl_category_default:completed_operation:' || a.id::text,make_date(a.tax_year,1,1),true,'tax-gl-category-default-v1'
from latest a where not exists (
 select 1 from public.tax_deduction_rules r where r.business_id=a.business_id and r.tax_year=a.tax_year
 and r.scope='business_override' and r.is_active and
 (r.rule_code='gl_category_default_' || a.account_id or r.match_conditions->'qbo_account_ids' ? a.account_id
  or lower(r.bookkeeping_category)=lower(a.account_name))
);
commit;
