import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import process from 'node:process';
import test from 'node:test';
import { vehicleDatabase } from './fixtures/vehicleDatabase.js';

test('staff mileage saves preserve attribution, scope and service-only access', { skip: !process.env.TAX_VEHICLE_TEST_CONTAINER }, () => {
  const db = vehicleDatabase();
  try {
    db.check(db.sql(`create table public.internal_staff_users(user_id uuid primary key,active boolean,role text);
      grant select on public.internal_staff_users to service_role;
      insert into public.internal_staff_users values('cccccccc-cccc-4ccc-8ccc-cccccccccccc',true,'operator');`));
    const migration = readFileSync('supabase/migrations/20261207160000_admin_vehicle_mileage_authority.sql', 'utf8');
    db.check(db.sql(migration + migration));
    db.check(db.sql(`set role service_role;
      do $$ declare b uuid:='11111111-1111-4111-8111-111111111111';
      staff uuid:='cccccccc-cccc-4ccc-8ccc-cccccccccccc'; v uuid; e uuid; r jsonb;
      entries jsonb:='[{"period_start":"2026-01-01","period_end":"2026-06-30","business_miles":100,"mileage_basis":"records","substantiation_status":"supported"}]';
      begin
        insert into public.tax_vehicles(business_id,display_name) values(b,'Test vehicle') returning id into v;
        insert into public.tax_vehicle_method_elections(business_id,vehicle_id,tax_year,method,effective_start,effective_end,source,authority,contract_version,elected_by)
          values(b,v,2026,'standard_mileage','2026-01-01','2026-12-31','test','customer','test',staff) returning id into e;
        begin perform public.replace_admin_tax_vehicle_mileage_entries(b,2026,v,'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',e,entries);
          raise exception 'customer allowed'; exception when insufficient_privilege then null; end;
        begin perform public.replace_admin_tax_vehicle_mileage_entries('22222222-2222-4222-8222-222222222222',2026,v,staff,e,entries);
          raise exception 'cross business allowed'; exception when serialization_failure then null; end;
        r:=public.replace_admin_tax_vehicle_mileage_entries(b,2026,v,staff,e,entries);
        if (r->>'total_deduction')::numeric<>72.5 then raise exception 'wrong amount'; end if;
        if not exists(select 1 from public.tax_vehicle_mileage_inputs where vehicle_id=v and source='admin' and confirmed_by=staff and deduction_amount=72.5) then raise exception 'missing attribution'; end if;
        if public.replace_admin_tax_vehicle_mileage_entries(b,2026,v,staff,e,entries)<>r then raise exception 'retry changed'; end if;
        if has_function_privilege('authenticated','public.replace_admin_tax_vehicle_mileage_entries(uuid,integer,uuid,uuid,uuid,jsonb)','execute') then raise exception 'customer RPC permission'; end if;
      end $$;`));
    assert.ok(true);
  } finally { db.cleanup(); }
});
