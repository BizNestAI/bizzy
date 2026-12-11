do $$
begin
 begin perform public.bizzi_conflict_test(false); raise exception 'guard did not reject';
 exception when sqlstate 'PT409' then if sqlerrm <> 'preview_expired' then raise exception 'message changed'; end if; end;
 if exists(select 1 from public.conflict_guard_test) then raise exception 'rejected guard wrote data'; end if;
 if public.bizzi_conflict_test(true) <> 7 then raise exception 'success changed'; end if;
 if not has_function_privilege('bizzi_conflict_test_caller','public.bizzi_conflict_test(boolean)','execute') then raise exception 'grant lost'; end if;
 if not (select prosecdef from pg_proc where oid='public.bizzi_conflict_test(boolean)'::regprocedure) then raise exception 'security changed'; end if;
 if not exists(select 1 from information_schema.columns where table_name='account_closures' and column_name='lease_until' and data_type='timestamp with time zone') then raise exception 'lease missing'; end if;
 begin perform public.bizzi_conflict_message_test(); exception when sqlstate 'PT409' then null; end;
 begin perform public.bizzi_real_serialization_test(); exception when serialization_failure then null; end;
end $$;
