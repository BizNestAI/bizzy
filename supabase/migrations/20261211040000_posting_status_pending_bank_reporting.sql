-- Reporting only: pending-bank guards are not QuickBooks write failures.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';
CREATE OR REPLACE FUNCTION public.get_plaid_account_recovery_facts(p_business_id uuid, p_plaid_env text, p_qbo_env text DEFAULT 'production'::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
declare
  a record; i public.plaid_items%rowtype; latest jsonb; successful jsonb;
  metrics jsonb; accounts jsonb := '[]';
  token_status text; token_at timestamptz; token_active boolean; token_connected_at timestamptz; policy boolean;
begin
  select auto_post_to_quickbooks into policy from public.business_profiles where id = p_business_id;
  select status, disconnected_at,is_active,coalesce(last_connected_at,created_at) into token_status, token_at,token_active,token_connected_at
    from public.quickbooks_tokens where business_id = p_business_id and qbo_env = p_qbo_env
    order by created_at desc limit 1;
  for a in select * from public.plaid_accounts where business_id = p_business_id and plaid_env = p_plaid_env order by id loop
    select * into i from public.plaid_items where business_id = p_business_id and plaid_env = p_plaid_env
      and plaid_item_id = a.plaid_item_id;
    select jsonb_build_object('id',id,'status',status,'started_at',started_at,'finished_at',finished_at,
      'failure_code',failure_code,'stage',meta->>'failure_stage','database_stage',meta->>'database_stage',
      'source_error_code',meta->>'source_error_code','reason',meta->>'reason') into latest
      from public.bank_sync_runs where business_id = p_business_id and plaid_item_id = a.plaid_item_id
      order by started_at desc, id desc limit 1;
    select jsonb_build_object('id',id,'started_at',started_at,'finished_at',finished_at) into successful
      from public.bank_sync_runs where business_id = p_business_id and plaid_item_id = a.plaid_item_id
        and status = 'completed' order by finished_at desc, id desc limit 1;
    select jsonb_build_object(
      'active_count', count(*), 'first_transaction_date', min(bt.date), 'latest_transaction_date', max(bt.date),
      'last_persisted_at', max(bt.created_at), 'last_mutation_at',max(bt.updated_at), 'last_observed_at',max(bt.last_seen_at),
      'missing_categorization',count(*) filter(where tc.id is null),
      'missing_processing_admission',count(*) filter(where r.id is null),
      'missing_both',count(*) filter(where tc.id is null and r.id is null),
      'required_processing_admission_missing',count(*) filter(where r.id is null and (tc.id is null or tc.status in ('needs_review','uncategorized','failed'))),
      'processing_count',count(*) filter(where r.status in ('pending','processing','failed') and (tc.id is null or tc.status in ('needs_review','uncategorized','failed'))),
      'active_lease_count',count(*) filter(where r.status = 'processing' and r.locked_at>now()-interval '10 minutes' and (tc.id is null or tc.status in ('needs_review','uncategorized','failed'))),
      'stale_lease_count',count(*) filter(where r.status='processing' and (r.locked_at is null or r.locked_at<=now()-interval '10 minutes') and (tc.id is null or tc.status in ('needs_review','uncategorized','failed'))),
      'dead_letter_count',count(*) filter(where r.status = 'dead_letter' and (tc.id is null or tc.status in ('needs_review','uncategorized','failed'))),
      'automation_failed_count',count(*) filter(where r.status in ('failed','dead_letter') and (tc.id is null or tc.status in ('needs_review','uncategorized','failed'))),
      'automation_due_count',count(*) filter(where r.status in ('pending','failed') and r.attempt_count<r.max_attempts and greatest(r.process_after,coalesce(r.blocked_until,r.process_after))<=now()),
      'review_count',count(*) filter(where (tc.status in ('needs_review','uncategorized') or (bt.accounting_review_required and coalesce(tc.status,'') not in ('excluded','ignored'))) and not bt.pending),
      'automation_last_attempt_at',max(coalesce(r.locked_at,r.processed_at,case when r.attempt_count>0 then r.updated_at end)),
      'automation_last_success_at',max(r.processed_at) filter(where r.status in ('completed','skipped')),
      'automation_error_at',max(r.updated_at) filter(where r.status in ('failed','dead_letter')),
      'automation_retry_candidate_at',min(greatest(r.process_after,coalesce(r.blocked_until,r.process_after)))
        filter(where r.status='failed' and r.attempt_count>0 and r.attempt_count < r.max_attempts
          and greatest(r.process_after,coalesce(r.blocked_until,r.process_after)) > now()),
      'posting_hold_count',count(*) filter(where tc.posting_hold_batch_id is not null and coalesce(b.posting_hold,true)),
      'receipt_reconciliation_count',count(*) filter(where q.status in ('pending','unknown','processing')),
      'pending_bank_posting_count',count(*) filter(where bt.pending and tc.post_error = 'pending_transaction_not_postable' and coalesce(q.status,'') <> 'failed'),
      'posting_failed_count',count(*) filter(where q.status = 'failed' or (tc.posting_status = 'posting_failed' and not (coalesce(bt.pending,false) and coalesce(tc.post_error,'') = 'pending_transaction_not_postable'))),
      'posting_last_attempt_at',max(coalesce(q.last_attempt_at,tc.last_post_attempt_at)),
      'posting_last_success_at',max(q.posted_at) filter(where q.status = 'posted'),
      'posting_error_at',max(coalesce(q.last_attempt_at,q.updated_at,tc.updated_at))
        filter(where q.status = 'failed' or (tc.posting_status = 'posting_failed' and not (coalesce(bt.pending,false) and coalesce(tc.post_error,'') = 'pending_transaction_not_postable'))),
      'qbo_auth_error_at',max(coalesce(q.last_attempt_at,q.updated_at,tc.updated_at)) filter(where
        coalesce(q.last_error->>'code',tc.post_error,'') in
          ('invalid_grant','qbo_reconnect_required','qbo_auth_required','vendor_qbo_auth_required','AuthenticationFailed')
        and coalesce(q.status,'')<>'posted' and coalesce(tc.status,'')<>'posted')
    ) into metrics
    from public.bank_transactions bt
    left join public.transaction_categorizations tc on tc.business_id = bt.business_id and tc.transaction_id = bt.id
    left join public.bookkeeping_processing_requests r on r.business_id = bt.business_id and r.transaction_id = bt.id
    left join public.qbo_posted_transactions q on q.business_id = bt.business_id and q.transaction_id = bt.id and q.qbo_env = p_qbo_env
    left join public.plaid_recovery_batches b on b.id = tc.posting_hold_batch_id and b.business_id = bt.business_id
    where bt.business_id = p_business_id and bt.plaid_env = p_plaid_env
      and bt.plaid_account_id = a.plaid_account_id and not bt.is_archived;
    -- Ledger reconciliation and held cohorts remain relevant after a bank row
    -- is archived. Imported date/count metrics above remain active-only.
    metrics := metrics || jsonb_build_object(
      'recovery_gap_review_count',(select count(*) from public.plaid_recovery_batches g where g.business_id=p_business_id
        and g.plaid_env=p_plaid_env and g.plaid_item_id=a.plaid_item_id and g.summary->>'workflow_kind'='reviewed_recovery'
        and g.summary->'before'->>'account_id'=a.plaid_account_id and g.status='preview_ready'),
      'posting_hold_count',(select count(*) from public.transaction_categorizations tc
        join public.bank_transactions bt on bt.id=tc.transaction_id and bt.business_id=tc.business_id
        join public.plaid_recovery_batches rb on rb.id=tc.posting_hold_batch_id and rb.business_id=tc.business_id
        where tc.business_id=p_business_id and bt.plaid_env=p_plaid_env and bt.plaid_account_id=a.plaid_account_id and rb.posting_hold),
      'receipt_reconciliation_count',(select count(*) from public.qbo_posted_transactions q
        join public.bank_transactions bt on bt.id=q.transaction_id and bt.business_id=q.business_id
        where q.business_id=p_business_id and bt.plaid_env=p_plaid_env and bt.plaid_account_id=a.plaid_account_id
          and q.qbo_env=p_qbo_env and q.status in ('pending','unknown','processing'))
    );
    accounts := accounts || jsonb_build_array(jsonb_build_object(
      'account',jsonb_build_object('id',a.plaid_account_id,'plaid_item_id',a.plaid_item_id,'name',a.name,'mask',a.mask,
        'connection_state',a.connection_state,'is_active',a.is_active,'disconnected_at',a.disconnected_at,'updated_at',a.updated_at,
        'plaid_env',a.plaid_env,'plaid_account_id',a.plaid_account_id,'official_name',a.official_name,'type',a.type,'subtype',a.subtype,
        'current_balance',a.current_balance,'available_balance',a.available_balance,'iso_currency_code',a.iso_currency_code,
        'connected_at',a.connected_at,'created_at',a.created_at,'last_sync_at',a.last_sync_at,'connection_state_version',a.connection_state_version,
        'reconnected_at',a.reconnected_at,'sync_gap_started_at',a.sync_gap_started_at,'sync_gap_last_event_at',a.sync_gap_last_event_at,'sync_gap_event_count',a.sync_gap_event_count),
      'item',jsonb_build_object('institution_id',i.institution_id,'institution_name',i.institution_name,'reconnect_state',i.reconnect_state,'status',i.status,
        'is_active',i.is_active,'disconnected_at',i.disconnected_at,'error_code',i.error_code,'updated_at',i.updated_at,
        'last_success_at',i.last_success_at),
      'latest_run',latest,'last_checkpoint',successful,'metrics',metrics,
      'mapped_to_qbo',exists(select 1 from public.plaid_qbo_account_mappings where business_id=p_business_id and plaid_account_id=a.plaid_account_id),
      'auto_post_enabled',coalesce(policy,false),'qbo_token_status',token_status,'qbo_token_active',token_active,'qbo_token_status_at',token_at,'qbo_token_connected_at',token_connected_at));
  end loop;
  return jsonb_build_object('observed_at',now(),'accounts',accounts);
end;
$function$
;
notify pgrst, 'reload schema';
commit;
