begin;
set local lock_timeout = '2s';
set local statement_timeout = '8s';

-- Explicit exclusion outranks provider-pending status. Change only the bounded
-- Excluded population; retain all tenant, account, date and posting fences.
do $$
declare
  signature text;
  function_oid oid;
  definition text;
  body text;
  before_properties jsonb;
  after_properties jsonb;
  old_guard constant text := 'cr.workflow_pending is not true';
  new_guard constant text := '(cr.workflow_pending is not true or lower(coalesce(p_status_filter, ''needs_review'')) = ''excluded'')';
begin
  foreach signature in array array[
    'public.get_bookkeeping_transactions_bounded(uuid,text,text,date,date,integer,integer)',
    'public.count_bookkeeping_transactions_bounded(uuid,text,text,date,date)'
  ] loop
    function_oid := to_regprocedure(signature);
    if function_oid is null then raise exception 'bounded_exclusion_function_missing: %', signature; end if;
    select pg_get_functiondef(p.oid), p.prosrc, to_jsonb(p)-'prosrc'
      into definition, body, before_properties from pg_proc p where p.oid=function_oid;
    if position(new_guard in body)=0 then
      if (length(body)-length(replace(body,old_guard,'')))/length(old_guard) <> 1
         or position('public.bookkeeping_transaction_matches_status' in body)=0
         or position('bt.business_id = p_business_id' in body)=0 then
        raise exception 'bounded_exclusion_function_contract_changed: %', signature;
      end if;
      execute replace(definition,body,replace(body,old_guard,new_guard));
    end if;
    select to_jsonb(p)-'prosrc' into after_properties from pg_proc p where p.oid=function_oid;
    if before_properties is distinct from after_properties then
      raise exception 'bounded_exclusion_function_properties_changed: %', signature;
    end if;
  end loop;
end $$;
notify pgrst,'reload schema';
commit;
