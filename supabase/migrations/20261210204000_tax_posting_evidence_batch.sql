-- A server-only, read-only batch replaces repeated small REST projections.
-- Return the same fields as the tax source scan, never whole provider payloads.
begin;
create or replace function public.read_tax_posting_evidence(p_business_id uuid, p_ids uuid[])
returns jsonb language plpgsql stable security invoker set search_path=public,pg_temp as $$
begin
  if p_business_id is null or p_ids is null or cardinality(p_ids)>500 then
    raise sqlstate '22023' using message='invalid_tax_posting_evidence_scope';
  end if;
  return jsonb_build_object(
    'catRows', coalesce((select jsonb_agg(to_jsonb(c)) from (
      select transaction_id,business_id,status,qbo_txn_id,qbo_txn_type,post_error,posted_at,decided_at,txn_name,
        final_qbo_account_id,final_qbo_account_name,suggested_qbo_account_id,suggested_qbo_account_name,
        meta->>'taxonomy_type' as taxonomy_type
      from public.transaction_categorizations where business_id=p_business_id and transaction_id=any(p_ids)
    ) c), '[]'::jsonb),
    'qboRows', coalesce((select jsonb_agg(to_jsonb(r)) from (
      select id,business_id,transaction_id,qbo_env,realm_id,qbo_txn_type,qbo_txn_id,qbo_sync_token,status,posted_at,error,
        response->'Line' as response_lines,response->'Purchase'->'Line' as response_purchase_lines,
        payload->'AccountRef' as payload_account_ref,payload->'Purchase'->'AccountRef' as payload_purchase_account_ref,
        response->'AccountRef' as response_account_ref,response->'Purchase'->'AccountRef' as response_purchase_account_ref
      from public.qbo_posted_transactions where business_id=p_business_id and transaction_id=any(p_ids)
    ) r), '[]'::jsonb)
  );
end $$;
revoke all on function public.read_tax_posting_evidence(uuid,uuid[]) from public,anon,authenticated;
grant execute on function public.read_tax_posting_evidence(uuid,uuid[]) to service_role;
notify pgrst,'reload schema';
commit;
