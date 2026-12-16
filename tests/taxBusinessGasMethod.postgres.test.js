import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import process from 'node:process';
import { vehicleDatabase } from './fixtures/vehicleDatabase.js';
test('annual business gas change includes all 109 distinct purchases and preserves mileage on both switches', {skip:!process.env.TAX_VEHICLE_TEST_CONTAINER},()=>{
 let seed=readFileSync('tests/fixtures/vehicleCommands.seed.sql','utf8').replace('generate_series(1,76)','generate_series(1,109)').replace(/update public.transaction_tax_classifications set user_override=true[^;]+;/,'');
 const db=vehicleDatabase({seed});
 try {
  db.check(db.sql(readFileSync('supabase/migrations/20261207120000_vehicle_amendment_matrix_scope.sql','utf8')));
  const migration=readFileSync('supabase/migrations/20261207140000_business_gas_method_scope.sql','utf8');
  db.check(db.sql(migration+migration));
  const result=db.check(db.sql(`set role service_role;
  do $$ declare b uuid:='11111111-1111-4111-8111-111111111111';u uuid:='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  base jsonb:='{"projectionId":"33333333-3333-4333-8333-333333333333","reason":"Business gas method test"}';ids jsonb;p jsonb;r jsonb;v uuid; begin
   base:=base||jsonb_build_object('sourceFingerprint',repeat('a',64));
   select jsonb_agg(transaction_id::text) into ids from (select transaction_id from public.transaction_tax_classifications order by transaction_id limit 69)t;
   p:=public.preview_tax_vehicle_command(b,2026,u,base||jsonb_build_object('action','assign','primaryVehicle',true,'transactionIds',ids));
   r:=public.apply_tax_vehicle_command(b,2026,u,(p->>'previewId')::uuid,'business-gas-assign-69');v:=(r->>'vehicleId')::uuid;
   p:=public.preview_tax_vehicle_command(b,2026,u,base||jsonb_build_object('action','amend','vehicleId',v,'method','standard_mileage','ownershipType','owned','confirmYearRecalculation',true,'eligibility','{"ownedOrLeased":true,"firstYearAvailable":true,"fleetUnderFive":true,"noDisallowedDepreciation":true}'::jsonb));
   if (p->'plan'->>'affectedCount')::integer<>109 then raise exception 'not all 109 gas purchases included';end if;
   perform public.apply_tax_vehicle_command(b,2026,u,(p->>'previewId')::uuid,'business-gas-standard-109');
   perform public.replace_tax_vehicle_mileage_entries(b,2026,v,u,(select id from public.tax_vehicle_method_elections where vehicle_id=v and status='active'),'[{"period_start":"2026-01-01","period_end":"2026-06-30","business_miles":200,"mileage_basis":"records","substantiation_status":"supported","finalize":false}]');
   p:=public.preview_tax_vehicle_command(b,2026,u,base||jsonb_build_object('action','amend','vehicleId',v,'method','actual_expenses','businessUsePercent',75,'ownershipType','owned','confirmYearRecalculation',true));
   if (p->'plan'->>'affectedCount')::integer<>109 or (p->'plan'->>'afterDeduction')::numeric<>4182 then raise exception 'actual gas totals mismatch %',p->'plan'->>'afterDeduction';end if;
   perform public.apply_tax_vehicle_command(b,2026,u,(p->>'previewId')::uuid,'business-gas-actual-109');
   if exists(select 1 from public.tax_vehicle_mileage_inputs where vehicle_id=v and status='active') then raise exception 'actual and mileage overlap';end if;
   p:=public.preview_tax_vehicle_command(b,2026,u,base||jsonb_build_object('action','amend','vehicleId',v,'method','standard_mileage','ownershipType','owned','confirmYearRecalculation',true,'eligibility','{"ownedOrLeased":true,"firstYearAvailable":true,"fleetUnderFive":true,"noDisallowedDepreciation":true}'::jsonb));
   if (p->'plan'->>'afterMileageDeduction')::numeric<>145 or (p->'plan'->>'afterDeduction')::numeric<>0 then raise exception 'standard mileage restoration mismatch';end if;
   perform public.apply_tax_vehicle_command(b,2026,u,(p->>'previewId')::uuid,'business-gas-standard-restore');
   if (select count(distinct transaction_id) from public.transaction_tax_classifications where business_id=b)<>109 or (select count(*) from public.transaction_tax_classifications where business_id=b)<>109 then raise exception 'duplicate purchases';end if;
   if not public.tax_is_business_gas_account('Auto:Gas') or public.tax_is_business_gas_account('Natural Gas') then raise exception 'fuel aliases mismatch';end if;
   raise notice 'PASS all 109 business gas purchases';
  end $$;`));
  assert.match(result.stderr,/PASS all 109/);
 }finally{db.cleanup();}
});

test('first-time Vehicle Expenses setup includes all 109 distinct purchases and preserves mileage on both switches', {skip:!process.env.TAX_VEHICLE_TEST_CONTAINER},()=>{
 let seed=readFileSync('tests/fixtures/vehicleCommands.seed.sql','utf8').replace('generate_series(1,76)','generate_series(1,109)').replace(/update public.transaction_tax_classifications set user_override=true[^;]+;/,'');
 const db=vehicleDatabase({seed});
 try {
  db.check(db.sql(readFileSync('supabase/migrations/20261207120000_vehicle_amendment_matrix_scope.sql','utf8')));
  const migration=readFileSync('supabase/migrations/20261207140000_business_gas_method_scope.sql','utf8');
  db.check(db.sql(migration+migration));
  const setupMigration=readFileSync('supabase/migrations/20261220010000_vehicle_expense_setup.sql','utf8');
  db.check(db.sql(setupMigration+setupMigration));
  db.check(db.sql("update public.transaction_tax_classifications set source_qbo_account_name='Vehicle Expenses',tax_category='unclassified',tax_treatment='{\"type\":\"unresolved\"}'::jsonb;"));
  const result=db.check(db.sql(`set role service_role;
  do $$ declare b uuid:='11111111-1111-4111-8111-111111111111';u uuid:='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  base jsonb:='{"projectionId":"33333333-3333-4333-8333-333333333333","reason":"Business gas method test"}';p jsonb;r jsonb;v uuid; begin
   base:=base||jsonb_build_object('sourceFingerprint',repeat('a',64));
   if not public.tax_is_business_gas_account('Vehicle Expenses') or public.tax_is_business_gas_account('Natural Gas') or public.tax_is_business_gas_account('Equipment Fuel') then raise exception 'vehicle aliases mismatch';end if;
   if has_function_privilege('authenticated','public.tax_is_business_gas_account(text)','execute') or has_function_privilege('anon','public.tax_is_business_gas_account(text)','execute') then raise exception 'fuel grants widened';end if;
   if exists(select 1 from public.tax_vehicles where business_id=b) then raise exception 'expected fresh vehicle setup';end if;
   p:=public.preview_tax_vehicle_command(b,2026,u,base||jsonb_build_object('action','amend','primaryVehicle',true,'method','standard_mileage','ownershipType','owned','confirmYearRecalculation',true,'eligibility','{"ownedOrLeased":true,"firstYearAvailable":true,"fleetUnderFive":true,"noDisallowedDepreciation":true}'::jsonb));
   if (p->'plan'->>'affectedCount')::integer<>109 then raise exception 'not all 109 gas purchases included';end if;
   r:=public.apply_tax_vehicle_command(b,2026,u,(p->>'previewId')::uuid,'business-gas-standard-109');v:=(r->>'vehicleId')::uuid;
   perform public.replace_tax_vehicle_mileage_entries(b,2026,v,u,(select id from public.tax_vehicle_method_elections where vehicle_id=v and status='active'),'[{"period_start":"2026-01-01","period_end":"2026-06-30","business_miles":200,"mileage_basis":"records","substantiation_status":"supported","finalize":false}]');
   p:=public.preview_tax_vehicle_command(b,2026,u,base||jsonb_build_object('action','amend','vehicleId',v,'method','actual_expenses','businessUsePercent',75,'ownershipType','owned','confirmYearRecalculation',true));
   if (p->'plan'->>'affectedCount')::integer<>109 or (p->'plan'->>'afterDeduction')::numeric<>4182 then raise exception 'actual gas totals mismatch %',p->'plan'->>'afterDeduction';end if;
   perform public.apply_tax_vehicle_command(b,2026,u,(p->>'previewId')::uuid,'business-gas-actual-109');
   if exists(select 1 from public.tax_vehicle_mileage_inputs where vehicle_id=v and status='active') then raise exception 'actual and mileage overlap';end if;
   p:=public.preview_tax_vehicle_command(b,2026,u,base||jsonb_build_object('action','amend','vehicleId',v,'method','standard_mileage','ownershipType','owned','confirmYearRecalculation',true,'eligibility','{"ownedOrLeased":true,"firstYearAvailable":true,"fleetUnderFive":true,"noDisallowedDepreciation":true}'::jsonb));
   if (p->'plan'->>'afterMileageDeduction')::numeric<>145 or (p->'plan'->>'afterDeduction')::numeric<>0 then raise exception 'standard mileage restoration mismatch';end if;
   perform public.apply_tax_vehicle_command(b,2026,u,(p->>'previewId')::uuid,'business-gas-standard-restore');
   if (select count(distinct transaction_id) from public.transaction_tax_classifications where business_id=b)<>109 or (select count(*) from public.transaction_tax_classifications where business_id=b)<>109 then raise exception 'duplicate purchases';end if;
   if not public.tax_is_business_gas_account('Auto:Gas') or public.tax_is_business_gas_account('Natural Gas') then raise exception 'fuel aliases mismatch';end if;
   raise notice 'PASS all 109 business gas purchases';
  end $$;`));
  assert.match(result.stderr,/PASS all 109/);
 }finally{db.cleanup();}
});
