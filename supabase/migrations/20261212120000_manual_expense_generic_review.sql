begin;
set local lock_timeout = '2s';
set local statement_timeout = '30s';

-- Re-evaluate legacy manual approvals without rewriting decisions or schedules.
-- Preserve the installed compiler's other fences, privileges and configuration.
do $migration$
declare o oid; definition text; original text; revised text;
  old_gate text := $old$ if x->>'protected_review_required'='true' or x->>'protected_review_reason' is not null then return jsonb_build_object('reason','protected_review_required'); end if;$old$;
  anchor text := E' if split then\n';
  new_gate text := $new$ -- Generic classifier uncertainty is resolved by a durable manual expense
 -- decision bound to the current transaction, source, account and QBO realm.
 -- Unknown vendors do not require a vendor rule after this approval.
 if x->>'protected_review_required'='true' or x->>'protected_review_reason' is not null then
  if not coalesce(
    x->>'protected_review_reason' in ('personal_or_owner_review','business_personal_ambiguity')
    and manual and c.decided_by in ('user','admin')
    and nullif(x->>'protected_workflow','') is null
    and not coalesce(split,false) and b.direction='OUTFLOW'
    and x->'manual_posting_identity'=identity, false)
  then return jsonb_build_object('reason','protected_review_required'); end if;
 end if;
 if split then
$new$;
begin
 o := to_regprocedure('public.canonical_posting_shape(public.transaction_categorizations,text)');
 if o is null then raise exception 'canonical_posting_shape_missing'; end if;
 select pg_get_functiondef(o), prosrc into definition, original from pg_proc where oid=o;
 if position(old_gate in original)=0 or position(anchor in original)=0 then
   raise exception 'canonical_posting_shape_review_gate_changed';
 end if;
 revised := replace(replace(original,old_gate,''),anchor,new_gate);
 execute replace(definition,original,revised);
end $migration$;
commit;
