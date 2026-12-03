import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import process from 'node:process';
import test from 'node:test';
import {vehicleDatabase} from './fixtures/vehicleDatabase.js';
test('admin method migration preserves staff authority, customer isolation and retry safety',{skip:!process.env.TAX_VEHICLE_TEST_CONTAINER},()=>{
 const db=vehicleDatabase();
 try {
 db.check(db.sql(`create table public.internal_staff_users(user_id uuid primary key,active boolean,role text); grant select on public.internal_staff_users to service_role;
 insert into public.internal_staff_users values('cccccccc-cccc-4ccc-8ccc-cccccccccccc',true,'operator');`));
 db.check(db.sql(`alter table public.tax_classification_overrides drop constraint tax_classification_overrides_source_check;
 alter table public.tax_classification_overrides add constraint tax_classification_overrides_source_check check(override_source in ('user','cpa','admin','bizzi_operator','system_correction','system_repair'));
 alter table public.transaction_tax_classifications drop constraint transaction_tax_classifications_source_check;
 alter table public.transaction_tax_classifications add constraint transaction_tax_classifications_source_check check(source in ('system','rule_engine','user','cpa','imported','bizzi_operator','system_repair'));
 alter table public.transaction_tax_classifications drop constraint transaction_tax_classifications_status_check;
 alter table public.transaction_tax_classifications add constraint transaction_tax_classifications_status_check check(classification_status in ('needs_review','needs_tax_review','auto_classified','user_confirmed','bizzi_operator_confirmed','cpa_confirmed','accountant_reviewed','excluded'));`));
 const migration=readFileSync('supabase/migrations/20261203120000_admin_vehicle_method_authority.sql','utf8');
 db.check(db.sql(migration+ migration));
 const result=db.check(db.sql(`set role service_role;
 do $$ declare b uuid:='11111111-1111-4111-8111-111111111111'; u uuid:='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'; staff uuid:='cccccccc-cccc-4ccc-8ccc-cccccccccccc'; p jsonb; r jsonb; v uuid; ids jsonb;
 base jsonb:=jsonb_build_object('projectionId','33333333-3333-4333-8333-333333333333','sourceFingerprint',repeat('a',64),'reason','Synthetic method confirmation'); begin
 select jsonb_agg(transaction_id) into ids from public.transaction_tax_classifications where not user_override;
 p:=public.preview_tax_vehicle_command(b,2026,u,base||jsonb_build_object('action','assign','primaryVehicle',true,'transactionIds',ids));
 r:=public.apply_tax_vehicle_command(b,2026,u,(p->>'previewId')::uuid,'customer-assign-123456'); v:=(r->>'vehicleId')::uuid;
 begin perform public.preview_admin_tax_vehicle_method(b,2026,u,base); raise exception 'customer entered staff RPC'; exception when insufficient_privilege then null;end;
 begin perform public.preview_admin_tax_vehicle_method(b,2026,staff,base||jsonb_build_object('action','exclude'));raise exception 'staff nonmethod allowed';exception when insufficient_privilege then null;end;
 p:=public.preview_admin_tax_vehicle_method(b,2026,staff,base||jsonb_build_object('action','amend','vehicleId',v,'method','actual_expenses','businessUsePercent',80,'ownershipType','owned','confirmYearRecalculation',true));
 r:=public.apply_admin_tax_vehicle_method(b,2026,staff,(p->>'previewId')::uuid,'staff-amendment-123456');
 if public.apply_admin_tax_vehicle_method(b,2026,staff,(p->>'previewId')::uuid,'staff-amendment-123456')<>r then raise exception 'retry differed';end if;
 if not exists(select 1 from public.tax_vehicle_method_elections where elected_by=staff and authority='bizzi_operator') then raise exception 'staff election mislabeled';end if;
 if not exists(select 1 from public.tax_classification_overrides where overridden_by=staff and override_source='bizzi_operator') then raise exception 'missing staff audit';end if;
 if exists(select 1 from public.transaction_tax_classifications where not user_override and source='bizzi_operator' and classification_status<>'bizzi_operator_confirmed') then raise exception 'incorrect staff status';end if;
 end $$;`));
 assert.equal(result.status,0);
 } finally {db.cleanup();}
});
