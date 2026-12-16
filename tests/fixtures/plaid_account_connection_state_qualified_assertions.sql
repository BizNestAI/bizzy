-- Isolated PostgreSQL regression: run qualified_setup.sql, then
-- 20261222010000_plaid_account_connection_state_qualified.sql, then this file.
-- Never run these fixtures against production.
begin;
insert into plaid_accounts select business_id,'sibling',plaid_item_id,plaid_env,gen_random_uuid(),name,mask,is_active,disconnected_at,disconnected_by,connection_state,connection_state_version,disconnect_metadata,sync_gap_started_at,sync_gap_last_event_at,sync_gap_event_count,reconnected_at,reconnected_by,qbo_account_id,auto_post_enabled,updated_at from plaid_accounts where plaid_account_id='account';
create temporary table preserved_accounts as select * from plaid_accounts;
create temporary table preserved_items as select * from plaid_items;
create table fixture_history (id integer, plaid_account_id text, category text);
insert into fixture_history values (1,'account','Meals');
set local role service_role;
select * from public.set_plaid_account_connection_state('00000000-0000-0000-0000-000000000001','account','disconnected','00000000-0000-0000-0000-000000000002','disconnect','test',0);
-- Same request must succeed even with the original expected version.
select * from public.set_plaid_account_connection_state('00000000-0000-0000-0000-000000000001','account','disconnected','00000000-0000-0000-0000-000000000002','disconnect','test',0);
reset role;
do $$ begin
 assert (select connection_state='disconnected' and not is_active and disconnected_at is not null and disconnected_by='00000000-0000-0000-0000-000000000002' and connection_state_version=1 from plaid_accounts where plaid_account_id='account'), 'disconnect failed';
 assert (select count(*)=1 from plaid_account_connection_audit), 'retry duplicated audit';
end $$;
select * from public.set_plaid_account_connection_state('00000000-0000-0000-0000-000000000001','account','disconnected','00000000-0000-0000-0000-000000000002','repeat','test',1);
do $$ begin
 assert (select connection_state_version=1 from plaid_accounts where plaid_account_id='account'), 'repeat changed version';
 begin
 perform public.set_plaid_account_connection_state('00000000-0000-0000-0000-000000000001','account','connected','00000000-0000-0000-0000-000000000002','stale','test',0);
 raise exception 'stale version accepted';
 exception when raise_exception then if sqlerrm <> 'account_connection_state_version_conflict' then raise; end if; end;
 begin
 perform public.set_plaid_account_connection_state('00000000-0000-0000-0000-000000000003','account','connected','00000000-0000-0000-0000-000000000002','tenant','test',1);
 raise exception 'wrong tenant accepted';
 exception when raise_exception then if sqlerrm <> 'plaid_account_not_found' then raise; end if; end;
end $$;
select * from public.set_plaid_account_connection_state('00000000-0000-0000-0000-000000000001','account','connected','00000000-0000-0000-0000-000000000002','reconnect','test',1);
do $$ begin
 assert (select connection_state='connected' and is_active and disconnected_at is null and reconnected_at is not null and connection_state_version=2 from plaid_accounts where plaid_account_id='account'), 'reconnect failed';
 assert not exists(select account_id,qbo_account_id,auto_post_enabled from plaid_accounts except select account_id,qbo_account_id,auto_post_enabled from preserved_accounts), 'mapping/settings changed';
 assert (select to_jsonb(a)=to_jsonb(p) from plaid_accounts a join preserved_accounts p using(business_id,plaid_account_id) where a.plaid_account_id='sibling'), 'sibling changed';
 assert not exists(select * from plaid_items except select * from preserved_items), 'item changed';
 assert (select count(*)=1 and min(category)='Meals' from fixture_history), 'history changed';
 assert not has_function_privilege('anon','public.set_plaid_account_connection_state(uuid,text,text,uuid,text,text,bigint)','execute'), 'anon grant';
 assert not has_function_privilege('authenticated','public.set_plaid_account_connection_state(uuid,text,text,uuid,text,text,bigint)','execute'), 'authenticated grant';
 assert has_function_privilege('service_role','public.set_plaid_account_connection_state(uuid,text,text,uuid,text,text,bigint)','execute'), 'missing service grant';
end $$;
update plaid_items set plaid_access_token=null;
do $$ begin
 begin
 perform public.set_plaid_account_connection_state('00000000-0000-0000-0000-000000000001','account','connected','00000000-0000-0000-0000-000000000002','revoked','test',2);
 raise exception 'revoked item accepted';
 exception when raise_exception then if sqlerrm <> 'plaid_item_relink_required' then raise; end if; end;
 assert (select count(*)=3 from plaid_account_connection_audit), 'failed calls wrote audit';
 raise notice 'Disconnect, retries, reconnect, version conflict, tenant isolation, revoked token, preservation and grants passed';
end $$;
rollback;
