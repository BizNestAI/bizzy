create role bizzi_conflict_test_caller;
create table public.account_closures(user_id uuid primary key);
create table public.conflict_guard_test(id int primary key);
create function public.bizzi_conflict_test(allowed boolean) returns integer language plpgsql security definer set search_path=public,pg_temp as $$
begin
 if not allowed then raise exception using errcode='40001',message='preview_expired'; end if;
 insert into public.conflict_guard_test values(1);
 return 7;
end $$;
revoke all on function public.bizzi_conflict_test(boolean) from public;
grant execute on function public.bizzi_conflict_test(boolean) to bizzi_conflict_test_caller;
create function public.bizzi_conflict_message_test() returns void language plpgsql as $$
begin raise exception 'stale_checkpoint' using errcode = '40001'; end $$;
create function public.bizzi_real_serialization_test() returns void language plpgsql as $$
declare actual_code text := '40001';
begin raise exception using errcode=actual_code,message='real_serialization'; end $$;
