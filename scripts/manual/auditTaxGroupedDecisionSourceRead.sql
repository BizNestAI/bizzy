begin read only;
select p.proname,
 position('v_active_source_ids uuid[]' in pg_get_functiondef(p.oid))>0 as materializes_source_eligibility,
 position('where b.business_id=p_business_id' in pg_get_functiondef(p.oid))>0 as tenant_scoped_source_read,
 not p.prosecdef as security_invoker,
 has_function_privilege('service_role',p.oid,'EXECUTE') as service_can_execute,
 has_function_privilege('anon',p.oid,'EXECUTE') as anon_can_execute,
 has_function_privilege('authenticated',p.oid,'EXECUTE') as authenticated_can_execute
from pg_proc p where p.oid='public.apply_grouped_tax_deduction_decision(uuid,integer,uuid,text,text,text,jsonb,text,jsonb,jsonb,jsonb,jsonb)'::regprocedure;
-- Saved operation and classification counts can be checked per business/year
-- after the user confirms a decision; this audit never submits a decision.
rollback;
