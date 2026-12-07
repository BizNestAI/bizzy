import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import process from "node:process";
import test from "node:test";
import { vehicleDatabase } from "./fixtures/vehicleDatabase.js";
const container = process.env.TAX_VEHICLE_TEST_CONTAINER;
test("production-shaped PostgreSQL vehicle amendments are atomic, authoritative and retry safe", { skip: !container }, () => {
  const db = vehicleDatabase();
  try {
    const result = db.check(db.sql(readFileSync("tests/fixtures/vehicleCommands.assert.sql", "utf8")));
    assert.match(result.stderr, /PASS vehicle commands:/);
  } finally { db.cleanup(); }
});

test("original grouped 76/70/six path survives the new database method guards", { skip: !container }, () => {
  const db = vehicleDatabase({ seed: "" });
  try {
    let fixture = readFileSync("tests/fixtures/vehicleDeduction.assert.sql", "utf8");
    fixture = fixture.replace("business_profiles(id) values", "business_profiles(id,user_id,business_name,industry,team_size,state,services_offered) values");
    for (const id of ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222", "33333333-3333-4333-8333-333333333333"]) fixture = fixture.replace(`('${id}')`, `('${id}','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','Synthetic','test',1,'NC','test')`);
    fixture = fixture.replace("bank_transactions(id,business_id)", "bank_transactions(id,business_id,plaid_item_id,plaid_account_id,plaid_transaction_id,date,name,amount)").replace("select gen_random_uuid(),b from generate_series(1,76)", "select gen_random_uuid(),b,'test','test',gen_random_uuid()::text,date '2026-06-15','Synthetic Gas',51 from generate_series(1,76)");
    fixture = fixture.replace("set user_override=true,classification_status", "set source='user',user_override=true,classification_status");
    fixture = fixture.replaceAll('"rule_code":"fixture_vehicle","tax_category":"vehicle_expense"', '"rule_code":"fixture_vehicle","explanation":"Synthetic vehicle decision","version":"test","tax_category":"vehicle_expense"');
    db.check(db.sql(fixture));
  } finally { db.cleanup(); }
});

test("method switching skips archived assignments outside the matrix and restores saved mileage", { skip: !container }, () => {
  const db = vehicleDatabase();
  try {
    const migration = readFileSync('supabase/migrations/20261207120000_vehicle_amendment_matrix_scope.sql', 'utf8');
    db.check(db.sql("grant update on public.tax_workspace_projections to service_role;"));
    let fixture = readFileSync('tests/fixtures/vehicleCommands.assert.sql', 'utf8');
    fixture = fixture.replace('hist integer;', 'hist integer;outside_id uuid;');
    const marker = " pr:=public.preview_tax_vehicle_command(b,2026,u,base||jsonb_build_object('action','amend','vehicleId',v,'method','actual_expenses','businessUsePercent',60,'ownershipType','owned','confirmYearRecalculation',true,'supersedeManual',true));";
    assert.ok(fixture.includes(marker));
    fixture = fixture.replace(marker, `
 select c.transaction_id into outside_id from public.transaction_tax_classifications c
 join public.tax_vehicle_transaction_assignments ta on ta.classification_id=c.id
 where ta.vehicle_id=v and c.transaction_id not in(cpa_id,manual_id) limit 1;
 select to_jsonb(c) into prior from public.transaction_tax_classifications c where transaction_id=outside_id;
 update public.bank_transactions set is_archived=true where id=outside_id;
 update public.tax_workspace_projections set projection_data=jsonb_set(projection_data,'{identityEvidence,matrixIncluded}',(projection_data->'identityEvidence'->'matrixIncluded')-outside_id::text);
 begin
  perform public.preview_tax_vehicle_command(b,2026,u,base||jsonb_build_object('action','exclude','transactionIds',jsonb_build_array(outside_id)));
  raise exception 'explicit out-of-matrix edit accepted';
 exception when insufficient_privilege then null;end;
` + marker);
    fixture = fixture.replace("jsonb_array_length(pr->'plan'->'skipped')<>1", "jsonb_array_length(pr->'plan'->'skipped')<>2");
    const after = " update public.transaction_tax_classifications set source='cpa',deductible_amount=10";
    assert.ok(fixture.includes(after));
    fixture = fixture.replace(after, `
 if (select to_jsonb(c) from public.transaction_tax_classifications c where transaction_id=outside_id) is distinct from prior then raise exception 'out-of-matrix record modified';end if;
 pr:=public.preview_tax_vehicle_command(b,2026,u,base||jsonb_build_object('action','amend','vehicleId',v,'method','standard_mileage','ownershipType','owned','confirmYearRecalculation',true,'eligibility','{"ownedOrLeased":true,"firstYearAvailable":true,"fleetUnderFive":true,"noDisallowedDepreciation":true}'::jsonb));
 perform public.apply_tax_vehicle_command(b,2026,u,(pr->>'previewId')::uuid,'restore-mileage-command-0001');
 if not exists(select 1 from public.tax_vehicle_mileage_inputs where vehicle_id=v and status='active' and business_miles=200) then raise exception 'saved mileage not restored';end if;
 if exists(select 1 from public.transaction_tax_classifications c join public.tax_vehicle_transaction_assignments ta on ta.classification_id=c.id where ta.vehicle_id=v and c.transaction_id<>outside_id and c.deductible_amount<>0) then raise exception 'gas and mileage double counted';end if;
 pr:=public.preview_tax_vehicle_command(b,2026,u,base||jsonb_build_object('action','amend','vehicleId',v,'method','actual_expenses','businessUsePercent',60,'ownershipType','owned','confirmYearRecalculation',true));
 perform public.apply_tax_vehicle_command(b,2026,u,(pr->>'previewId')::uuid,'actual-again-command-0001');
` + after);
    const baseline = db.sql(fixture);
    assert.notEqual(baseline.status, 0);
    assert.match(baseline.stderr, /vehicle_scope_outside_matrix/);
    db.check(db.sql(migration + migration));
    const result = db.check(db.sql(fixture));
    assert.match(result.stderr, /PASS vehicle commands:/);
  } finally { db.cleanup(); }
});
