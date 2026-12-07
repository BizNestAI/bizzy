begin;
set local lock_timeout='2s';
set local statement_timeout='8s';

-- The rejected similarity candidate belongs to a different source charge.
-- Validate its date against THAT charge, not the charge being scheduled.
-- Preserve receipt ownership, source identity, provider-write and posting fences.
do $migration$
declare
 d text;
 old_owner text := 'or other_b.plaid_env is distinct from b.plaid_env or other_b.amount is distinct from b.amount or other_b.date is distinct from b.date';
 new_owner text := 'or other_b.plaid_env is distinct from b.plaid_env or other_b.amount is distinct from b.amount or other_b.date::text is distinct from candidate->>''txn_date''';
 old_receipt text := 'or receipt.response->>''TxnDate'' is distinct from b.date::text or (receipt.response->>''TotalAmt'')::numeric is distinct from abs(b.amount)';
 new_receipt text := 'or receipt.response->>''TxnDate'' is distinct from other_b.date::text or (receipt.response->>''TotalAmt'')::numeric is distinct from abs(other_b.amount)';
begin
 d := pg_get_functiondef('public.inspect_distinct_charge_schedule(uuid,uuid,text)'::regprocedure);
 if position(old_owner in d)>0 and position(old_receipt in d)>0 then
   d := replace(replace(d,old_owner,new_owner),old_receipt,new_receipt);
   execute d;
 elsif position(new_owner in d)=0 or position(new_receipt in d)=0 then
   raise exception 'Unexpected distinct charge inspection definition';
 end if;
end $migration$;

-- CREATE OR REPLACE retains the original service-only execution ACL and owner.
notify pgrst,'reload schema';
commit;
