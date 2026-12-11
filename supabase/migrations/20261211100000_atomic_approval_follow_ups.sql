-- Approval follow-ups are committed with the decision, never fire-and-forget.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';
alter table public.vendor_rule_learning_jobs
  add column if not exists actor_type text not null default 'user',
  add column if not exists approval_context jsonb;

create or replace function public.enqueue_manual_approval_follow_up()
returns trigger language plpgsql security definer set search_path=pg_catalog,public as $$
declare ctx jsonb := new.meta->'approval_follow_up';
begin
  if ctx->>'version' is distinct from '1'
     or nullif(ctx->>'approval_key','') is null
     or ctx->>'approval_key' is distinct from new.meta->>'approval_idempotency_key'
     or new.status not in ('approved','auto_approved','handled') then return new; end if;
  if tg_op='UPDATE' and old.meta->'approval_follow_up'->>'approval_key'=ctx->>'approval_key' then return new; end if;
  insert into public.vendor_rule_learning_jobs
    (business_id,transaction_id,actor_id,actor_type,status,attempt_count,last_error,process_after,updated_at,claimed_by,claimed_at,completed_at,approval_context)
  values (new.business_id,new.transaction_id,nullif(ctx->>'actor_id','')::uuid,coalesce(ctx->>'actor_type','user'),
    'pending',0,null,now(),now(),null,null,null,
    ctx || jsonb_build_object('final_qbo_account_id',new.final_qbo_account_id,'final_qbo_account_name',new.final_qbo_account_name))
  on conflict (business_id,transaction_id) do update set
    actor_id=excluded.actor_id,actor_type=excluded.actor_type,status='pending',attempt_count=0,last_error=null,
    process_after=excluded.process_after,updated_at=excluded.updated_at,claimed_by=null,claimed_at=null,completed_at=null,
    approval_context=excluded.approval_context;
  return new;
end;
$$;
revoke all on function public.enqueue_manual_approval_follow_up() from public,anon,authenticated;
drop trigger if exists enqueue_manual_approval_follow_up on public.transaction_categorizations;
create trigger enqueue_manual_approval_follow_up after insert or update on public.transaction_categorizations
for each row execute function public.enqueue_manual_approval_follow_up();

-- A worker crash must not strand processing jobs forever. Claims remain bounded
-- and SKIP LOCKED; the per-claim owner prevents stale completion writes.
create or replace function public.claim_vendor_rule_learning_jobs(
  p_worker_id text,p_batch_size integer default 25,p_business_id uuid default null,p_now timestamptz default now()
) returns setof public.vendor_rule_learning_jobs
language plpgsql security definer set search_path=public as $$
begin
  update public.vendor_rule_learning_jobs set status='dead_letter',last_error='learning_worker_lease_expired',
    claimed_by=null,claimed_at=null,updated_at=p_now
  where status='processing' and attempt_count>=5 and coalesce(claimed_at,updated_at)<p_now-interval '10 minutes'
    and (p_business_id is null or business_id=p_business_id);
  return query with due as (
    select job.id from public.vendor_rule_learning_jobs job
    where (job.status in ('pending','failed') or
      (job.status='processing' and coalesce(job.claimed_at,job.updated_at)<p_now-interval '10 minutes'))
      and job.attempt_count<5 and job.process_after<=p_now
      and (p_business_id is null or job.business_id=p_business_id)
    order by job.process_after,job.created_at for update skip locked
    limit greatest(1,least(coalesce(p_batch_size,25),100))
  ) update public.vendor_rule_learning_jobs job set status='processing',attempt_count=job.attempt_count+1,
    claimed_by=p_worker_id,claimed_at=p_now,updated_at=p_now
    from due where job.id=due.id returning job.*;
end;
$$;
revoke all on function public.claim_vendor_rule_learning_jobs(text,integer,uuid,timestamptz) from public,anon,authenticated;
grant execute on function public.claim_vendor_rule_learning_jobs(text,integer,uuid,timestamptz) to service_role;
notify pgrst,'reload schema';
commit;
