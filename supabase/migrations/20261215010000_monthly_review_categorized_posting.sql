begin;
set local lock_timeout='2s';
set local statement_timeout='8s';

-- Inspection and confirmation use the same checks. Confirmation repairs only
-- advisory matching failures, under the existing posting identity lock.
create or replace function public.prepare_monthly_review_categorized_posting(
 p_business_id uuid,p_transaction_id uuid,p_account_id text,p_actor_id uuid default null,
 p_apply boolean default false,p_env text default 'production'
) returns jsonb language plpgsql security definer set search_path=pg_catalog,public as $$
declare c public.transaction_categorizations; b public.bank_transactions; i public.qbo_posted_transactions;
 x jsonb; evidence jsonb; allowed text[]:=array['match_check_unavailable','duplicate_check_unavailable','incoming_deposit_needs_match','retained_posting_blocker'];
begin
 if p_apply then
  perform public.assert_canonical_manual_actor(p_business_id,p_actor_id,'admin');
  perform public.lock_bookkeeping_exclusion_identity(p_business_id,p_transaction_id);
  perform 1 from public.bank_transactions where business_id=p_business_id and id=p_transaction_id for update;
  perform 1 from public.transaction_categorizations where business_id=p_business_id and transaction_id=p_transaction_id for update;
  perform 1 from public.qbo_posted_transactions where business_id=p_business_id and transaction_id=p_transaction_id for update;
  perform 1 from public.bookkeeping_posting_jobs where business_id=p_business_id and transaction_id=p_transaction_id for update;
 end if;
 select * into c from public.transaction_categorizations where business_id=p_business_id and transaction_id=p_transaction_id;
 select * into b from public.bank_transactions where business_id=p_business_id and id=p_transaction_id;
 select * into i from public.qbo_posted_transactions where business_id=p_business_id and transaction_id=p_transaction_id;
 x:=coalesce(c.meta,'{}');
 if c.transaction_id is null or b.id is null or c.status not in ('approved','auto_approved','handled','failed')
  or p_account_id is null or c.final_qbo_account_id is distinct from p_account_id
  or b.pending or b.is_archived or c.is_archived or c.excluded_at is not null
  or coalesce(x->>'taxonomy_type','')<>''
 then return jsonb_build_object('recoverable',false,'reason','categorized_posting_required'); end if;
 if not (coalesce(c.post_error,'')=any(allowed) or coalesce(x->>'post_block_reason','')=any(allowed) or coalesce(x->>'auto_post_block_reason','')=any(allowed))
  or (nullif(c.post_error,'') is not null and not(c.post_error=any(allowed)))
  or (nullif(x->>'post_block_reason','') is not null and not(x->>'post_block_reason'=any(allowed)))
  or (nullif(x->>'auto_post_block_reason','') is not null and not(x->>'auto_post_block_reason'=any(allowed)))
 then return jsonb_build_object('recoverable',false,'reason','independent_posting_blocker'); end if;
 -- A child request ID is an intent identity, not a provider write. Receipts,
 -- actual write events, unresolved attempted writes and live leases are facts.
 if c.qbo_txn_id is not null or c.posted_at is not null or i.qbo_txn_id is not null
  or (i.id is not null and (i.status not in ('pending','failed','processing') or i.qbo_env is distinct from p_env))
  or (i.response is not null and i.response::jsonb not in ('{}'::jsonb,'null'::jsonb))
  or x->>'matched_existing_qbo'='true' or x->>'incoming_deposit_match_status'='confirmed'
  or x->>'existing_qbo_match_confirmed'='true' or x->>'qbo_duplicate_detection_confidence'='DETERMINISTIC_EXISTING'
  or exists(select 1 from jsonb_array_elements(case when jsonb_typeof(x->'qbo_duplicate_candidates')='array' then x->'qbo_duplicate_candidates' else '[]'::jsonb end) d where d->>'deterministic'='true')
  or x->>'ambiguous_provider_outcome'='true' or x->>'qbo_write_may_have_occurred'='true'
  or x->>'posting_reconcile_before_retry'='true'
  or nullif(x->>'provider_write_started_at','') is not null or nullif(x->>'qbo_write_started_at','') is not null
  or i.response_summary->>'qbo_write_may_have_occurred'='true' or i.last_error->>'qbo_write_may_have_occurred'='true'
  or i.lease_expires_at>statement_timestamp()
  or exists(select 1 from public.bank_qbo_matches where business_id=p_business_id and bank_transaction_id=p_transaction_id and status='confirmed')
  or exists(select 1 from public.bookkeeping_posting_jobs where business_id=p_business_id and transaction_id=p_transaction_id and (lease_expires_at>statement_timestamp() or state='reconciling'))
  or exists(select 1 from public.bookkeeping_interactive_posting_commands cmd where cmd.business_id=p_business_id and p_transaction_id=any(cmd.transaction_ids)
   and (cmd.state in ('accepted','claimed','processing','posting','posted') or cardinality(cmd.qbo_receipt_ids)>0
    or exists(select 1 from jsonb_array_elements(coalesce(cmd.event_timeline,'[]')) e where e->>'event' in ('qbo_write_started','provider_http_request_started','qbo_write_completed','receipt_confirmed'))))
  or exists(select 1 from public.bookkeeping_post_attempts a where a.business_id=p_business_id and a.transaction_id=p_transaction_id
   and (a.qbo_txn_id is not null or a.status not in ('failed','skipped') or a.response_summary->>'qbo_write_may_have_occurred'='true'
    or a.status='failed' and not(coalesce(a.error_message,'')=any(allowed))))
 then return jsonb_build_object('recoverable',false,'reason','provider_or_active_posting_evidence'); end if;
 -- Legacy processing intents may be closed only with the recorded initial
 -- guard failure, before any attempted write. Never infer this from a timeout.
 if i.status='processing' and not exists(select 1 from public.bookkeeping_post_attempts a
  where a.business_id=p_business_id and a.transaction_id=p_transaction_id and a.status='failed'
   and a.error_message='retained_posting_blocker' and a.attempted_at>=i.processing_started_at)
 then return jsonb_build_object('recoverable',false,'reason','unresolved_provider_intent'); end if;
 if not p_apply then return jsonb_build_object('recoverable',true); end if;
 evidence:=jsonb_build_object('actor_id',p_actor_id,'at',statement_timestamp(),'selected_qbo_account_id',p_account_id,
  'post_error',c.post_error,'post_block_reason',x->>'post_block_reason','auto_post_block_reason',x->>'auto_post_block_reason',
  'request_id',i.request_id,'qbo_write_may_have_occurred',false);
 update public.qbo_posted_transactions set status='failed',processing_started_at=null,lease_expires_at=null,
  response_summary=coalesce(response_summary,'{}')||jsonb_build_object('qbo_write_may_have_occurred',false,'monthly_review_match_recovery',evidence),
  updated_at=statement_timestamp() where id=i.id;
 update public.transaction_categorizations set post_error=null,post_after=null,
  meta=(x-'post_block_reason'-'auto_post_block_reason'-'incoming_deposit_match_id'-'incoming_deposit_match_status'-'incoming_deposit_candidates')||
   jsonb_build_object('posting_in_progress',false,'posting_failure_code',null,'posting_failure_retryable',true,
    'monthly_review_match_recovery',evidence,'resolution_mode','categorize_as_new','user_selected_resolution','categorize_new',
    'resolution_selected_by',p_actor_id,'resolution_selected_at',statement_timestamp(),'resolution_selection_source','monthly_review_post',
    'incoming_deposit_resolution',jsonb_build_object('resolution','categorize_as_new','approved_at',statement_timestamp(),
     'approved_by',p_actor_id,'selected_qbo_account_id',p_account_id,'source','monthly_review_post')),
  updated_at=statement_timestamp()
 where business_id=p_business_id and transaction_id=p_transaction_id;
 return jsonb_build_object('recoverable',true,'prepared',true);
end $$;
alter function public.prepare_monthly_review_categorized_posting(uuid,uuid,text,uuid,boolean,text) owner to postgres;
revoke all on function public.prepare_monthly_review_categorized_posting(uuid,uuid,text,uuid,boolean,text) from public,anon,authenticated;
grant execute on function public.prepare_monthly_review_categorized_posting(uuid,uuid,text,uuid,boolean,text) to service_role;
notify pgrst,'reload schema';
commit;
