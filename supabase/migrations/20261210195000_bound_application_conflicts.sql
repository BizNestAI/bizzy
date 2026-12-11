-- Business conflicts must reach the caller, not enter PostgREST's automatic
-- serialization retry loop. Real PostgreSQL serialization errors are untouched.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';
do $migration$
declare fn record; definition text;
begin
  for fn in
    select p.oid, pg_get_functiondef(p.oid) as definition
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.prokind = 'f'
      and p.prolang = (select oid from pg_language where lanname = 'plpgsql')
      and p.prosrc ~* $pattern$errcode\s*=\s*'40001'$pattern$
  loop
    definition := regexp_replace(fn.definition,
      $pattern$(errcode\s*=\s*)'40001'$pattern$, $replacement$\1'PT409'$replacement$, 'gi');
    -- CREATE OR REPLACE retains owner, grants, security mode and function options.
    -- Only explicit application RAISE codes change; guards and writes do not.
    execute definition;
  end loop;
end;
$migration$;

-- Additive repair for projects where the closure workflow predates its lease.
alter table public.account_closures add column if not exists lease_until timestamptz;
notify pgrst, 'reload schema';
commit;
